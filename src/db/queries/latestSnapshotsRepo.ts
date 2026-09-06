import { sql } from 'drizzle-orm';
import { db } from '../client.js';
import { latestSnapshots, latestOldSnapshots } from '../schema.js';
import { createLogger } from '../../logger.js';

const log = createLogger({ namespace: 'db.latestSnapshots' });

export type Metric = 'rap' | 'exists';

export interface LatestSnapshotInsert {
  itemId: number;
  metric: Metric;
  value: number;
  capturedAt: Date;
}

export interface LatestSnapshotRow {
  item_id: number;
  metric: Metric;
  value: number;
  captured_at: number;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Single upsert. Takes excluded.value only when the new captured_at is
// newer (or equal); otherwise keeps the existing value. captured_at is
// always MAX so the latest known timestamp is preserved.
export async function upsertLatestSnapshot(
  itemId: number,
  metric: Metric,
  value: number,
  capturedAt: Date,
): Promise<void> {
  return log.timerFn(
    `upsert latest ${metric} ${itemId}`,
    async () => {
      db.insert(latestSnapshots)
        .values({ itemId, metric, value, capturedAt })
        .onConflictDoUpdate({
          target: [latestSnapshots.itemId, latestSnapshots.metric],
          set: {
            value: sql`CASE WHEN excluded.captured_at >= ${latestSnapshots.capturedAt} THEN excluded.value ELSE ${latestSnapshots.value} END`,
            capturedAt: sql`MAX(${latestSnapshots.capturedAt}, excluded.captured_at)`,
          },
        })
        .run();
    },
    'debug',
  );
}

// Single upsert for the "old" reference. The 1-hour gate is enforced in
// application code: only commit when the new row is at least 1 hour older
// than the matching latest_snapshots.captured_at for this (item, metric).
// If latest_snapshots has no row yet, the gate holds — there must be a
// "latest" before we can have an "old".
//
// The gate is implemented in code rather than as a SQL ON CONFLICT WHERE
// because that WHERE only applies on UPDATE (an existing conflict), not on
// INSERT (a fresh row). Pre-checking in code catches both cases.
export async function upsertOldLatestSnapshot(
  itemId: number,
  metric: Metric,
  value: number,
  capturedAt: Date,
): Promise<void> {
  return log.timerFn(
    `upsert old latest ${metric} ${itemId}`,
    async () => {
      const latest = db
        .select({ captured_at: latestSnapshots.capturedAt })
        .from(latestSnapshots)
        .where(
          sql`${latestSnapshots.itemId} = ${itemId} AND ${latestSnapshots.metric} = ${metric}`,
        )
        .get() as { captured_at: number | Date } | undefined;
      if (!latest) return;
      const latestCapturedAt =
        latest.captured_at instanceof Date
          ? Math.floor(latest.captured_at.getTime() / 1000)
          : latest.captured_at;
      if (Math.floor(capturedAt.getTime() / 1000) >= latestCapturedAt - 3600) return;
      db.insert(latestOldSnapshots)
        .values({ itemId, metric, value, capturedAt })
        .onConflictDoUpdate({
          target: [latestOldSnapshots.itemId, latestOldSnapshots.metric],
          set: {
            value: sql`excluded.value`,
            capturedAt: sql`excluded.captured_at`,
          },
        })
        .run();
    },
    'debug',
  );
}

// Batch upsert. All chunks commit in a single transaction so a crash cannot
// leave a partially-updated table behind. The caller (runFeed) wraps the
// matching snapshots insert in the same transaction so the two tables stay
// consistent.
//
// The 1-hour gate for latest_old_snapshots is enforced in code by pre-
// reading latest_snapshots once per (item, metric) and skipping rows that
// are not at least 1 hour older than the matching latest captured_at. The
// setWhere on ON CONFLICT only catches UPDATE scenarios; this gate catches
// INSERT scenarios too.
export async function upsertLatestSnapshotsBatch(rows: LatestSnapshotInsert[]): Promise<number> {
  return log.timerFn(`upsert latest batch (${rows.length})`, async () => {
    if (rows.length === 0) return 0;
    let written = 0;
    // Pre-load latest_snapshots captured_at per (item, metric) so we can
    // evaluate the gate without a per-row subquery.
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
          sql`${latestSnapshots.itemId} IN (${sql.join(itemIds.map((id) => sql`${id}`), sql`, `)})`,
        )
        .all() as { itemId: number; metric: Metric; capturedAt: number | Date }[];
      for (const row of existing) {
        const ts =
          row.capturedAt instanceof Date
            ? Math.floor(row.capturedAt.getTime() / 1000)
            : row.capturedAt;
        latestByItem.set(`${row.itemId}:${row.metric}`, ts);
      }
    }
    // Partition rows: those that pass the gate go to latest_old_snapshots.
    const oldRows: LatestSnapshotInsert[] = [];
    for (const row of rows) {
      const latestTs = latestByItem.get(`${row.itemId}:${row.metric}`);
      if (latestTs === undefined) continue;
      const rowTs = Math.floor(row.capturedAt.getTime() / 1000);
      if (rowTs < latestTs - 3600) oldRows.push(row);
    }
    db.transaction((tx) => {
      for (const batch of chunk(rows, 250)) {
        const result = tx
          .insert(latestSnapshots)
          .values(batch)
          .onConflictDoUpdate({
            target: [latestSnapshots.itemId, latestSnapshots.metric],
            set: {
              value: sql`CASE WHEN excluded.captured_at >= ${latestSnapshots.capturedAt} THEN excluded.value ELSE ${latestSnapshots.value} END`,
              capturedAt: sql`MAX(${latestSnapshots.capturedAt}, excluded.captured_at)`,
            },
          })
          .returning({ itemId: latestSnapshots.itemId })
          .all();
        written += result.length;
      }
      if (oldRows.length > 0) {
        for (const batch of chunk(oldRows, 250)) {
          tx.insert(latestOldSnapshots)
            .values(batch)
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

export async function getLatestValue(
  itemId: number,
  metric: Metric,
): Promise<LatestSnapshotRow | null> {
  return log.timerFn(`get latest value ${metric} ${itemId}`, async () => {
    const row = db
      .select({
        item_id: latestSnapshots.itemId,
        metric: latestSnapshots.metric,
        value: latestSnapshots.value,
        captured_at: latestSnapshots.capturedAt,
      })
      .from(latestSnapshots)
      .where(sql`${latestSnapshots.itemId} = ${itemId} AND ${latestSnapshots.metric} = ${metric}`)
      .get();
    return (row as LatestSnapshotRow | undefined) ?? null;
  }, 'debug');
}

export async function getOldLatestValue(
  itemId: number,
  metric: Metric,
): Promise<LatestSnapshotRow | null> {
  return log.timerFn(`get old latest value ${metric} ${itemId}`, async () => {
    const row = db
      .select({
        item_id: latestOldSnapshots.itemId,
        metric: latestOldSnapshots.metric,
        value: latestOldSnapshots.value,
        captured_at: latestOldSnapshots.capturedAt,
      })
      .from(latestOldSnapshots)
      .where(sql`${latestOldSnapshots.itemId} = ${itemId} AND ${latestOldSnapshots.metric} = ${metric}`)
      .get();
    return (row as LatestSnapshotRow | undefined) ?? null;
  }, 'debug');
}