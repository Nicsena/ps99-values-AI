import { lt, sql } from 'drizzle-orm';
import { db } from '../client.js';
import { snapshots, latestSnapshots, latestOldSnapshots } from '../schema.js';
import { createLogger } from '../../logger.js';

const log = createLogger({ namespace: 'db.snapshots' });

export type Metric = 'rap' | 'exists';

export type LatestValues = Map<number, number>;

export interface SnapshotInsert {
  itemId: number;
  value: number;
  capturedAt: Date;
}

export interface HistoryRawPoint {
  captured_at: number;
  value: number;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Latest value per item for a given metric. Reads from the pre-aggregated
// latest_snapshots table (one row per (item_id, metric), PK lookup). The
// table is populated by runFeed in the same transaction as snapshots
// inserts, so this is always consistent with the raw history.
export async function getLatestValues(metric: Metric): Promise<LatestValues> {
  return log.timerFn(`get latest values ${metric}`, async () => {
    const rows = db
      .select({ item_id: latestSnapshots.itemId, value: latestSnapshots.value })
      .from(latestSnapshots)
      .where(sql`${latestSnapshots.metric} = ${metric}`)
      .all();
    return new Map(rows.map((r) => [r.item_id, r.value]));
  }, 'debug');
}

// Batch insert; all chunks commit in a single transaction so a crash cannot
// leave a partial hour behind.
// Timestamps are stored at second precision, so two syncs within the same
// second target the same point; those conflicts take the newer value rather
// than dropping it. Returns the number of rows written.
//
// Also dual-writes to latest_snapshots and latest_old_snapshots inside the
// same transaction so the pre-aggregated "latest value" tables stay in sync
// with the raw history. The latest_old_snapshots upsert is gated by a
// 1-hour rule in code so a fresh row (no prior latest_old_snapshots entry)
// is also gated.
export async function insertSnapshots(metric: Metric, rows: SnapshotInsert[]): Promise<number> {
  return log.timerFn(`insert snapshots ${metric} (${rows.length})`, async () => {
    if (rows.length === 0) return 0;
    let written = 0;
    // Pre-load latest_snapshots captured_at per (item, metric) so we can
    // evaluate the gate without per-row subqueries.
    const itemIds = Array.from(new Set(rows.map((r) => r.itemId)));
    const latestByItem = new Map<string, number>();
    if (itemIds.length > 0) {
      const existing = db
        .select({
          itemId: latestSnapshots.itemId,
          metric: latestSnapshots.metric,
          capturedAt: latestSnapshots.capturedAt,
        })
        .from(latestSnapshots)
        .where(
          sql`${latestSnapshots.itemId} IN (${sql.join(itemIds.map((id) => sql`${id}`), sql`, `)}) AND ${latestSnapshots.metric} = ${metric}`,
        )
        .all() as { itemId: number; metric: string; capturedAt: number | Date }[];
      for (const row of existing) {
        const ts =
          row.capturedAt instanceof Date
            ? Math.floor(row.capturedAt.getTime() / 1000)
            : row.capturedAt;
        latestByItem.set(`${row.itemId}:${row.metric}`, ts);
      }
    }
    const oldRows = rows.filter((row) => {
      const latestTs = latestByItem.get(`${row.itemId}:${metric}`);
      if (latestTs === undefined) return false;
      const rowTs = Math.floor(row.capturedAt.getTime() / 1000);
      return rowTs < latestTs - 3600;
    });
    db.transaction((tx) => {
      for (const batch of chunk(rows, 250)) {
        const result = tx
          .insert(snapshots)
          .values(batch.map((row) => ({ ...row, metric })))
          .onConflictDoUpdate({
            target: [snapshots.itemId, snapshots.metric, snapshots.capturedAt],
            set: { value: sql`excluded.value` },
          })
          .returning({ id: snapshots.id })
          .all();
        written += result.length;
      }
      // latest_snapshots: take excluded.value only when the new captured_at
      // is newer (or equal); otherwise keep the existing value. captured_at
      // is always MAX so the latest known timestamp is preserved. This
      // guards against out-of-order writes clobbering a fresher row's
      // value.
      for (const batch of chunk(rows, 250)) {
        tx.insert(latestSnapshots)
          .values(batch.map((row) => ({ itemId: row.itemId, metric, value: row.value, capturedAt: row.capturedAt })))
          .onConflictDoUpdate({
            target: [latestSnapshots.itemId, latestSnapshots.metric],
            set: {
              value: sql`CASE WHEN excluded.captured_at >= ${latestSnapshots.capturedAt} THEN excluded.value ELSE ${latestSnapshots.value} END`,
              capturedAt: sql`MAX(${latestSnapshots.capturedAt}, excluded.captured_at)`,
            },
          })
          .run();
      }
      // latest_old_snapshots: gated (rows pre-filtered above). Only rows
      // whose captured_at is at least 1 hour older than the matching
      // latest_snapshots row are written.
      if (oldRows.length > 0) {
        for (const batch of chunk(oldRows, 250)) {
          tx.insert(latestOldSnapshots)
            .values(batch.map((row) => ({ itemId: row.itemId, metric, value: row.value, capturedAt: row.capturedAt })))
            .onConflictDoUpdate({
              target: [latestOldSnapshots.itemId, latestOldSnapshots.metric],
              set: {
                value: sql`excluded.value`,
                capturedAt: sql`excluded.captured_at`,
              },
            })
            .run();
        }
      }
    });
    return written;
  }, 'debug');
}

export async function loadHistory(
  itemId: number | null | undefined,
  metric: Metric,
  limit = 200,
): Promise<HistoryRawPoint[]> {
  return log.timerFn(`load history ${itemId ?? 'null'} ${metric}`, async () => {
    if (!itemId) return [];
    return (await db.all<HistoryRawPoint>(
      sql`SELECT captured_at, value FROM (
            SELECT captured_at, value FROM snapshots
            WHERE item_id = ${itemId} AND metric = ${metric}
            ORDER BY captured_at DESC LIMIT ${limit}
          ) ORDER BY captured_at ASC`,
    )) as HistoryRawPoint[];
  }, 'debug');
}

export async function countSnapshots(
  itemId: number | null | undefined,
  metric: Metric,
): Promise<number> {
  return log.timerFn(`count snapshots ${itemId ?? 'null'} ${metric}`, async () => {
    if (!itemId) return 0;
    const rows = (await db.all<{ total: number }>(
      sql`SELECT COUNT(*) AS total FROM snapshots
          WHERE item_id = ${itemId} AND metric = ${metric}`,
    )) as { total: number }[];
    return rows[0]?.total ?? 0;
  }, 'debug');
}

export async function pruneSnapshotsOlderThan(cutoffDate: Date): Promise<number> {
  return log.timerFn(`prune snapshots older than ${cutoffDate.toISOString()}`, async () => {
    const result = await db.delete(snapshots).where(lt(snapshots.capturedAt, cutoffDate));
    return result.changes;
  }, 'debug');
}
