# latest_snapshots Pre-Aggregation

Status: **In progress**
Created: 2026-09-05
Shipped: (pending — will update with commit hash on completion)

## Goal

Eliminate the per-query `GROUP BY + MAX + self-join` aggregations on `snapshots`
that drive the listings and item-detail queries. Replace them with two small
pre-aggregated tables (`latest_snapshots`, `latest_old_snapshots`) that are
populated during ingest. Restore the `(+/−N/hr)` suffix on the items page card
(`public/js/items.js:99-102`) that was lost when the original `hour_exists`
window-function CTE was removed.

## Background

After the previous round of fixes, the listings query cold-cache runs in
1.5–3s. The breakdown:

- Two `LATEST_*` CTEs (`latest` for rap, `latest_exists` for exists) using
  `GROUP BY item_id + MAX(captured_at) + self-join` — ~1.5–2s combined.
- The `listRowsFiltered` items LEFT JOIN + sort — ~0.5s.
- The `countItemsFiltered` re-runs the same two CTEs — ~1.5–2s.

Pre-aggregation makes every "latest value" lookup a PK join against a ~14k-row
table. Cold-cache target: <200ms.

## Decisions confirmed with the user

- Pre-aggregated `latest_snapshots` table (Path A in the docs review).
- Backfill runs inside the `0008` migration (~60–120s on dev/instance DB,
  one-time).
- Dual-write inside the existing `runFeed` transaction.
- Tie-breaker for `ROW_NUMBER` in the backfill: `ORDER BY captured_at DESC,
  value DESC` (per the audit report's recommendation).
- `latest_old_snapshots` is populated by an `ON CONFLICT ... DO UPDATE ...
  WHERE` clause that gates updates to "at least 1 hour older than the matching
  `latest_snapshots` row." This is the only way to avoid clobbering the "old"
  row with a fresh one during the same cycle.

## Files to add / modify

### Schema (`src/db/schema.ts`)

Add two new tables after the `snapshots` definition:

```ts
// Pre-aggregated "latest value" per (item, metric). Reads from listings,
// item detail, and similar-items queries become PK joins instead of
// GROUP BY + MAX + self-join aggregations against snapshots. ~14k rows.
// Updated in the same runFeed transaction as snapshots inserts.
export const latestSnapshots = sqliteTable(
  'latest_snapshots',
  {
    itemId: integer('item_id').notNull().references(() => items.id, { onDelete: 'cascade' }),
    metric: text('metric', { enum: ['rap', 'exists'] }).notNull(),
    value: integer('value').notNull(),
    capturedAt: integer('captured_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.itemId, t.metric] })],
);

// Pre-aggregated "old" value per (item, metric). Used by the listings page
// to restore existsPerHour (the (+/-N/hr) suffix on the items card) without
// the original hour_exists CTE. The "old" row is the latest snapshot whose
// captured_at is at least 1 hour older than the matching latest_snapshots
// row. The 1-hour gate is enforced by the ON CONFLICT DO UPDATE WHERE clause
// in the ingest write path.
export const latestOldSnapshots = sqliteTable(
  'latest_old_snapshots',
  {
    itemId: integer('item_id').notNull().references(() => items.id, { onDelete: 'cascade' }),
    metric: text('metric', { enum: ['rap', 'exists'] }).notNull(),
    value: integer('value').notNull(),
    capturedAt: integer('captured_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.itemId, t.metric] })],
);
```

Plus inferred `LatestSnapshot` and `LatestOldSnapshot` types.

### Migration (`drizzle/0008_latest_snapshots.sql`)

```sql
CREATE TABLE `latest_snapshots` (
  `item_id` integer NOT NULL,
  `metric` text NOT NULL,
  `value` integer NOT NULL,
  `captured_at` integer NOT NULL,
  PRIMARY KEY (`item_id`, `metric`),
  FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
INSERT INTO `latest_snapshots` (item_id, metric, value, captured_at)
SELECT item_id, metric, value, captured_at FROM (
  SELECT item_id, metric, value, captured_at,
    ROW_NUMBER() OVER (PARTITION BY item_id, metric ORDER BY captured_at DESC, value DESC) rn
  FROM snapshots
) WHERE rn = 1;--> statement-breakpoint
CREATE TABLE `latest_old_snapshots` (
  `item_id` integer NOT NULL,
  `metric` text NOT NULL,
  `value` integer NOT NULL,
  `captured_at` integer NOT NULL,
  PRIMARY KEY (`item_id`, `metric`),
  FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
INSERT INTO `latest_old_snapshots` (item_id, metric, value, captured_at)
SELECT item_id, metric, value, captured_at FROM (
  SELECT item_id, metric, value, captured_at,
    ROW_NUMBER() OVER (PARTITION BY item_id, metric ORDER BY captured_at DESC, value DESC) rn
  FROM snapshots
  WHERE captured_at <= unixepoch() - 3600
) WHERE rn = 1;
```

The backfill uses `ROW_NUMBER() OVER (PARTITION BY item_id, metric ORDER BY
captured_at DESC, value DESC)` — the value-DESC tie-breaker is the audit
report's recommended convention (and now the project's convention).

Plus `drizzle/meta/0008_snapshot.json` and `_journal.json` entry.

### New repo (`src/db/queries/latestSnapshotsRepo.ts`)

Functions:

- `upsertLatestSnapshot(itemId, metric, value, capturedAt)` — uses
  `INSERT ... ON CONFLICT (item_id, metric) DO UPDATE SET value=excluded.value,
  captured_at=MAX(captured_at, excluded.captured_at)`. The MAX guards against
  out-of-order writes.
- `upsertOldLatestSnapshot(itemId, metric, value, capturedAt)` — uses
  `INSERT ... ON CONFLICT (item_id, metric) DO UPDATE SET value=excluded.value,
  captured_at=excluded.captured_at WHERE excluded.captured_at < (SELECT
  captured_at FROM latest_snapshots WHERE item_id=excluded.item_id AND
  metric=excluded.metric) - 3600`. The WHERE gates updates to "at least 1
  hour older than latest."
- `upsertLatestSnapshotsBatch(rows)` — used by ingest after a sync cycle.
  One transaction.
- `getLatestValue(itemId, metric)` — single PK read.
- `getOldLatestValue(itemId, metric)` — single PK read.

### Ingest dual-write (`src/services/sync/ingest.ts`)

`runFeed` writes to `snapshots` in chunks of 250 inside a transaction. Add a
parallel bulk upsert to both `latest_snapshots` and `latest_old_snapshots`
inside the same transaction.

The dual-write sequence per chunk:

```ts
db.transaction((tx) => {
  // 1. existing snapshots insert (unchanged)
  for (const batch of chunk(rows, 250)) {
    tx.insert(snapshots).values(batch.map(...)).onConflictDoUpdate(...).run();
  }

  // 2. NEW: latest_snapshots upsert (always wins)
  for (const batch of chunk(rows, 250)) {
    tx.insert(latestSnapshots)
      .values(batch.map(r => ({ itemId: r.itemId, metric, value: r.value, capturedAt: r.capturedAt })))
      .onConflictDoUpdate({
        target: [latestSnapshots.itemId, latestSnapshots.metric],
        set: { value: sql`excluded.value`, capturedAt: sql`MAX(${latestSnapshots.capturedAt}, excluded.captured_at)` },
      })
      .run();
  }

  // 3. NEW: latest_old_snapshots upsert (1-hour gate)
  for (const batch of chunk(rows, 250)) {
    tx.insert(latestOldSnapshots)
      .values(batch.map(r => ({ itemId: r.itemId, metric, value: r.value, capturedAt: r.capturedAt })))
      .onConflictDoUpdate({
        target: [latestOldSnapshots.itemId, latestOldSnapshots.metric],
        set: { value: sql`excluded.value`, capturedAt: sql`excluded.captured_at` },
        setWhere: sql`excluded.captured_at < (
          SELECT captured_at FROM latest_snapshots
          WHERE item_id = excluded.item_id AND metric = excluded.metric
        ) - 3600`,
      })
      .run();
  }
});
```

The `setWhere` option in drizzle's `onConflictDoUpdate` emits the SQL WHERE
clause that gates the UPDATE.

### Reader rewrite (`src/db/queries/listings.ts`)

Replace every `LATEST_*_CTE` and `ROW_NUMBER / MAX(captured_at)` pattern with
a direct LEFT JOIN against `latest_snapshots`. Add a `latest_old_snapshots`
JOIN for the existsPerHour restoration.

```ts
// New: latest_snapshots LEFT JOINs (no CTEs).
// Each visible row gets rap + exists from latest_snapshots, plus
// latest_old_snapshots for existsPerHour computation in JS.
const LATESTS_JOIN = sql.raw(`
  LEFT JOIN latest_snapshots l_rap   ON l_rap.item_id   = i.id AND l_rap.metric   = 'rap'
  LEFT JOIN latest_snapshots l_exists ON l_exists.item_id = i.id AND l_exists.metric = 'exists'
  LEFT JOIN latest_old_snapshots o_exists ON o_exists.item_id = i.id AND o_exists.metric = 'exists'
`);
```

Functions updated:
- `LATEST_CTE` / `LATEST_EXISTS_CTE` — removed; replaced with joins.
- `listRowsFiltered` — direct joins + per-row existsPerHour computation.
- `countItemsFiltered` — direct joins.
- `listRowsRaw` — direct join.
- `similarItemsFor` — direct joins.
- `variantsForItem` — direct joins.
- `totalLatestExists` — direct join.

`getLatestValues` in `src/db/queries/snapshotsRepo.ts` becomes a direct read
against `latest_snapshots` (and `latestOldSnapshots` for the old value where
needed).

`loadHistory`, `countSnapshots`, `pruneSnapshotsOlderThan` stay on
`snapshots` (full history needed).

### Comment update (`src/services/rapService.ts:500`)

Update the `FilteredItem.existsPerHour` JSDoc to reflect the new state:

```ts
/** Per-hour change in exists count over the most recent ~hour. Populated
 * by `latest_old_snapshots` (see `src/db/queries/latestSnapshotsRepo.ts`).
 * Returns `null` when the item lacks an "old" reference (no snapshot from
 * ≥1h ago) or when elapsed time is <10 minutes. */
existsPerHour: number | null;
```

### Tests (`tests/latestSnapshotsRepo.test.ts`)

- `upsertLatestSnapshot` writes and reads back.
- `upsertLatestSnapshot` with an older `captured_at` does not overwrite a newer row.
- `upsertLatestSnapshot` with a newer `captured_at` does overwrite an older row.
- `upsertOldLatestSnapshot` is a no-op when new `captured_at` is within 1 hour of `latest_snapshots.captured_at`.
- `upsertOldLatestSnapshot` updates when new `captured_at` is at least 1 hour older.
- `getLatestValue` / `getOldLatestValue` round-trip.
- FK cascade: deleting the item removes both rows.

## Risks and mitigations

1. **Dual-write atomicity**: same transaction, so if `latest_old_snapshots`
   insert fails, the `snapshots` insert also rolls back. Acceptable.

2. **Out-of-order writes**: handled by `MAX(captured_at, excluded.captured_at)`
   in the latest_snapshots upsert. The unique constraint on
   `(item_id, metric, captured_at)` in `snapshots` already prevents ties.

3. **Backfill cost**: 60–120s on dev DB and same on instance DB. One-time per
   environment. The migrator runs `ensureSchema()` at startup before the app
   serves; the cost is bounded.

4. **Cache key enumeration drift**: future cache keys added in
   `src/cache/index.ts` or `src/services/rapService.ts` that aren't in the
   narrow invalidation list will go stale after a sync. Mitigated by a code
   comment listing the prefixes; future enhancement: switch to a scoped
   cache API so prefixes are enumerable.

5. **Path B fallback**: if the 1-hour gate logic in `latest_old_snapshots`
   proves fragile in production, Path B (per-item on-demand subquery) is
   available as a fallback. Estimated cold-cache cost: 75–220ms vs Path A's
   50–150ms.

6. **WAL lock contention during `ensureSchema()`**: stop the dev server
   before applying `0008`. Documented in `scripts/apply-snapshots-index.ts`.

## Caveats

- The `(+N/hr)` suffix rendering is conditional on non-zero rates
  (`items.js:100` filters out zero rates). Items with no change still show
  no suffix. Items with no data show `—`. Behavior matches the original
  rendering.
- On a fresh DB (no history), `latest_old_snapshots` is empty; the first
  sync produces `existsPerHour = null` for all rows. The second sync fills in.
- On existing DBs with history, the `0008` backfill populates both tables
  fully from the start.

## Order of execution

1. Schema additions (`src/db/schema.ts`).
2. Migration (`drizzle/0008_latest_snapshots.sql` + meta + journal).
3. Repo (`src/db/queries/latestSnapshotsRepo.ts`).
4. Ingest dual-write (`src/services/sync/ingest.ts`).
5. Reader rewrite (`src/db/queries/listings.ts`, `src/db/queries/snapshotsRepo.ts`).
6. JSDoc update (`src/services/rapService.ts`).
7. Tests.
8. Apply migration to dev DB.
9. Append docs to `ai/plans/database-query-performance.md` + `ai/DATABASE-STATE.html`.
10. Typecheck, lint, tests, build.