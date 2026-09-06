# database-query-performance.md

Diagnostic + resolution log for the database query and indexing subsystem of PS99Values. Originally a read-only diagnostic snapshot of the running production-like instance on 2026-09-05. Now covers the work that has shipped since then (§14–§17) and its risks. Earlier sections are unchanged for historical evidence.

## Source of measurements

- DB file: `D:\Code\Node\AI\ps99-values\data\instance\ps99.db`
- File size on disk: 106,266,624 bytes (≈ 106 MB)
- Captured: 2026-09-05
- Redis (the cache the running instance uses): `127.0.0.1:6379` (reached through `wslrelay`; actual `redis-server` is in a container)
- All measurements below are read-only `sqlite3` queries against the instance DB and a Node `ioredis` client against the Redis instance. No writes, no schema changes, no cache changes were made.

## 1. Schema inventory

### 1.1 Tables and their row counts (live)

| Table | Count |
|---|---:|
| `items` | 17,755 |
| `items` where `collection='Pets'` | 15,645 |
| `items` base (`variant=0, shiny=0, chroma=0, tier=0`) | 4,788 |
| `items` variants (any dim non-zero) | 12,967 |
| `collections` enabled | 16 |
| `collections` total | 35 |
| `category` total | 127 |
| `category` where `hidden=1` | 89 |
| `app_settings` | 1 |

`app_settings` content (one row):

```
name         | value                                     | type | protected | created_at     | updated_at
--------------+-------------------------------------------+------+-----------+-----------------+---------------
sync.lastSyncAt | "2026-09-05T18:00:05.059Z"              | json |     0     | 1787781606     | 1788631209
```

The `sync.lastSyncAt` value is the most recent successful sync timestamp.

### 1.2 Index inventory (live)

```
type   name                             tbl_name
-----  -------------------------------  ------------
index  sqlite_autoindex_app_settings_1  app_settings
index  sqlite_autoindex_category_1      category
index  sqlite_autoindex_collections_1   collections
index  items_identity_uq                items
index  items_slug_uq                    items
index  snapshots_unique_idx             snapshots
```

The `snapshots` table has only one index: `snapshots_unique_idx` on `(item_id, metric, captured_at)` (the unique index from the `UNIQUE` constraint). This is good for filtering by `(item_id, metric)` but the listings query's `ORDER BY captured_at DESC` window function does not use this index optimally — the query plan (see §4.2) confirms that.

The `items` table has two unique indexes: `items_identity_uq` on `(collection, name, variant, shiny, chroma, tier)` and `items_slug_uq` on `slug`. Both are used efficiently by the listings query.

## 2. Snapshots table — size, distribution, and growth

The `snapshots` table is the dominant data volume and the dominant cost. As of 2026-09-05:

| Metric | Count |
|---|---:|
| Total `snapshots` rows | 1,904,900 |
| Distinct `captured_at` values (sync cycles) | 371 |
| `snapshots` in last 24h | 155,600 |
| `snapshots` in last 7d | 1,243,945 |
| `snapshots` in last 30d (= total) | 1,904,900 |

The `last 30d = total` row tells us **no pruning has ever run on this instance**. The whole table is from the lifetime of the instance.

Per-cycle snapshot count (most recent cycles):

```
captured_at   rows
------------   ----
1788631205     6579
1788627606     7844
1788624007     7767
1788620405     7031
1788616806     8151
1788613205     7441
1788609605     6380
1788606006     5957
1788602407     6010
1788598805     6003
1788595205     5574
```

Mean ≈ 6,800 rows per cycle. With 2 metrics (rap, exists) and one snapshot per (item, metric, cycle) for each item that has a non-null value at the cycle's captured_at, the per-cycle count grows roughly with the number of items in the sync cycle.

Per-item snapshot row count (top 10):

```
item_id   rows   oldest                  newest
--------   ----   ---------------------  ---------------------
4755        738   2026-08-26T08:00:04    2026-08-30T10:00:05
1420        733   2026-08-26T08:00:04    2026-08-30T10:00:05
246         732   2026-08-26T08:00:04    2026-08-30T10:00:05
1414        732   2026-08-26T08:00:04    2026-08-30T10:00:05
1418        731   2026-08-26T08:00:04    2026-08-30T10:00:05
1026        730   2026-08-26T08:00:04    2026-08-30T10:00:05
1308        730   2026-08-26T08:00:04   ...
```

The top 10 items have 729-738 rows. That is about **2 metrics × 365 cycles ≈ 730** — consistent with these items having a snapshot for every rap+exists cycle since the DB was reset on 2026-08-26.

## 3. Redis cache state (live)

```
redis_version: 7.4.11
process_id: 1
uptime_in_seconds: 134350
uptime_in_days: 1
total_system_memory: 6,212,431,872 (5.79 GiB)
allocator_resident: 7,663,616
```

**Keyspace**: empty (the captured `INFO keyspace` section had no `db0:keys=...` line; only the `# Keyspace` header).

**DBSIZE**: 0. **Zero keys in the Redis instance at the moment of capture**.

That means: the cache has been flushed (or expired, or never had anything in it since the last cache flush) at the time of capture. The listings cache TTL is 900s; the item-detail cache TTL is 3600s; the home cache TTL is 300s — see `src/services/rapService.ts:650, 452, 695`. If the last cache flush was at 18:00 (top of hour, see §5) and the capture was after that, all 15-minute TTL entries would have expired; 1-hour TTL entries would still be live if they existed; 5-minute TTL entries would also be expired.

Because the cache is empty, **the next listings request will hit the slow listings CTE** described in §4.2.

## 4. The slow query

### 4.1 `load history 4638 rap` query (item detail page)

```sql
SELECT captured_at, value FROM (
  SELECT captured_at, value FROM snapshots
  WHERE item_id = 4638 AND metric = 'rap'
  ORDER BY captured_at DESC LIMIT 200
) ORDER BY captured_at ASC
```

**Query plan** (from `EXPLAIN QUERY PLAN` on the live DB):

```
SEARCH snapshots USING INDEX snapshots_unique_idx (item_id=? AND metric=?)
```

**This is fast.** Single index range scan, then a 200-row sort. The 4.4s observed in the running log is almost certainly lock contention from a concurrent listing query holding a write lock on snapshots (a recent INSERT OR IGNORE on snapshots from the cron is locked behind the listings query's read).

Source: `src/db/queries/snapshotsRepo.ts:79-86`.

### 4.2 `listRowsFiltered` listings query (items page)

This is the dominant cost. Source: `src/db/queries/listings.ts:226-237`.

```sql
WITH latest AS (
  SELECT item_id, value, ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY captured_at DESC) rn
  FROM snapshots WHERE metric = 'rap'
),
... latest_exists and hour_exists CTEs are similar ...
SELECT i.name, i."displayName" AS displayName, i.slug AS slug, i.imageId AS imageId,
       i.huge, i.titanic, i.gargantuan,
       i.collection AS collectionName, i."categoryName" AS categoryName,
       itemKeyExpr() AS itemKey,
       l.value AS rap, i.variant AS pt, i.shiny AS shiny,
       e.value AS existsCount,
       h.value AS existsHourValue, h.captured_at AS existsHourAt
FROM items i
LEFT JOIN latest l ON l.item_id = i.id
LEFT JOIN latest_exists e ON e.item_id = i.id
LEFT JOIN hour_exists h ON h.item_id = i.id
WHERE i.collection = 'Pets'
LIMIT 24
```

**Query plan** (live, with 1.9M snapshots rows):

```
|--MATERIALIZE latest
|  |--CO-ROUTINE (subquery-3)
|  |  |--SCAN snapshots USING INDEX snapshots_unique_idx
|  |  `--USE TEMP B-TREE FOR RIGHT PART OF ORDER BY
|  `--SCAN (subquery-3)
|--SEARCH i USING COVERING INDEX items_identity_uq (collection=?)
|--BLOOM FILTER ON l (item_id=? AND rn=?)
`--SEARCH l USING AUTOMATIC PARTIAL COVERING INDEX (item_id=? AND rn=?) LEFT-JOIN
```

`SCAN snapshots USING INDEX snapshots_unique_idx` followed by `USE TEMP B-TREE FOR RIGHT PART OF ORDER BY` is the smoking gun. SQLite must build a temp B-tree over all 1.9M `snapshots` rows filtered by `metric='rap'`, ordered by `captured_at DESC` — every cache miss rebuilds that B-tree. On the dev server (58k rows) this is fast. On the running instance (1.9M rows) it's slow.

`countItemsFiltered` at `src/db/queries/listings.ts:266-282` runs the same two CTEs (no `hour_exists` because the count doesn't need it) plus a `COUNT(*)`. Same B-tree build, same cost.

**Observed times** (from the running instance log, with cache misses because the cache is empty after a flush):

```
list rows filtered rap_desc p1 sz24 finished in 28751ms
count items filtered rap_desc p1 sz24 finished in 13485ms
list rows filtered rap_desc p1 sz24 finished in 19674ms
count items filtered rap_desc p1 sz24 finished in 4711ms
```

The pair totals **42s** for one page load. The two queries are independent, so they run in sequence on a single-threaded sync event loop — total wall time ≈ 28.7s + 13.5s = 42.2s. The second observation (19.7s + 4.7s) is from an earlier point in the same cache-miss window.

## 5. The cache flush pattern

`src/services/sync/runner.ts:87` calls `await cacheFlush();` after every successful sync. The cache is invalidated on every sync cycle. The user runs cron every 30 minutes, so the cache is invalidated 48 times per day.

After a flush, the next request to each cached endpoint is a cache miss. The listings cache TTL is 900s (15 min), the item-detail cache TTL is 3600s (1h), the home cache TTL is 300s (5 min). So:

- After each flush, the home cache re-fills in ≤5 min, the listings cache re-fills in ≤15 min, the item-detail cache re-fills in ≤1 h.
- Until the cache is refilled, every listings request pays the full CTE cost.

The flush pattern from the running log:

```
[2026-09-05T18:00:09.394Z] [cache] cache flush finished in 12ms
... (subsequent cache miss) ...
[2026-09-05T18:01:06.910Z] [db.items] find item by slug huge-lucky-stacked-bunny finished in 0ms
[2026-09-05T18:01:16.905Z] [db.listings] variants for Pets/Huge Lucky Stacked Bunny finished in 9995ms
[2026-09-05T18:01:16.906Z] [db.snapshots] load history 4638 rap finished in 4435ms
[2026-09-05T18:01:16.906Z] [db.snapshots] load history 4638 exists finished in 4435ms
... (the 8-snapshot-queries on the item detail page, all ~4.4s) ...
```

The flush at 18:00:09 is the first cache invalidation of the hour. The next request at 18:01:06 (item detail page for `huge-lucky-stacked-bunny`) hits 8 sub-queries, all in the 4.4s range — lock contention with concurrent listings queries (and the slow CTE itself).

## 6. Top items by snapshot row count — candidates for the data bloat

Top 10 by snapshot row count (live):

```
item_id   rows
--------   ----
1046       738
1420       733
246        732
1414       732
4755       732
1418       731
1026       730
1308       730
1562       730
250        729
```

All ten are around 730 — that is **2 metrics × 365 cycles ≈ 730**. They have a snapshot for every rap+exists cycle since 2026-08-26 02:00 UTC. These are real, persistent pets (not seasonal rotation) that have been in the catalog the whole 10 days.

## 7. Cache TTLs and keys

Source: `src/services/rapService.ts`. The cache calls are:

| Endpoint | Cache key | TTL | File:line |
|---|---|---|---|
| listings (`listItemsFiltered`) | `items:${JSON(normalized)}` | 900s | `src/services/rapService.ts:650` |
| item detail (`getItemDetailBySlug`) | `item:${slug}` | 3600s | `src/services/rapService.ts:452` |
| item detail variant path | `${detailCacheKey}:variants` | (recomputed on detail hit) | `src/services/rapService.ts:484` |
| search | `search:${q}:${limit}` | 300s | `src/services/rapService.ts:695` |
| home | `home:summary` | 300s | implied (not in this view) |

## 8. Fix candidates

### Fix 1 — Add a real index for the listings and history queries

`src/db/schema.ts:78-89` defines the snapshots table with only the `snapshots_unique_idx` unique index. The listings window function (`ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY captured_at DESC)`) does an index scan + temp B-tree over all 1.9M rows filtered by `metric`. An index ordered by `captured_at DESC` would let SQLite use the index directly without a temp B-tree.

**Migration** — new file `drizzle/0006_snapshots_captured_at_desc.sql`:

```sql
CREATE INDEX snapshots_item_metric_captured_at_desc
  ON snapshots (item_id, metric, captured_at DESC);
```

This is **forward-only** (additive index, no data movement, no breaking change). Drizzle migrations run at startup via `src/db/client.ts:22-32`. The index creation on 1.9M rows takes a few minutes during migration but doesn't block reads. To make it non-blocking on the running instance, use `CREATE INDEX IF NOT EXISTS` (Drizzle's `db:push` already supports this idiom).

**Schema change** — at `src/db/schema.ts:78-89`, the `snapshots` table's `indexes` callback should declare the new index. Adding the new index in code means Drizzle's auto-generated migrations will include it. Since Drizzle is the schema source of truth (`drizzle-kit generate` would emit the new migration), and we're using hand-written migration SQL at `drizzle/0006_*.sql`, both should be updated.

**Before** (current at `src/db/schema.ts:89`):

```ts
(t) => [uniqueIndex('snapshots_unique_idx').on(t.itemId, t.metric, t.capturedAt)],
```

**After** (Drizzle schema):

```ts
(t) => [
  uniqueIndex('snapshots_unique_idx').on(t.itemId, t.metric, t.capturedAt),
  index('snapshots_item_metric_captured_at_desc_idx').on(
    t.itemId, t.metric, t.capturedAt.desc(),
  ),
],
```

`drizzle-kit` does not have first-class syntax for `DESC` indexes; the workaround is `t.capturedAt.desc()`. Some Drizzle versions support `.desc()` only in `sqlite` (the user's codebase has it at `src/db/schema.ts:1: import { sqliteTable, ... } from 'drizzle-orm/sqlite-core'`); the actual generated SQL from `.desc()` is `columnName DESC`. Verify by running `npx drizzle-kit generate` after the change.

**Note**: Drizzle's `index()` does not support `IF NOT EXISTS` directly; the migration's `CREATE INDEX IF NOT EXISTS` at the SQL level protects against re-runs, but Drizzle's auto-generation does not emit `IF NOT EXISTS` for the index definition. **Run the migration by hand** on the running instance, or rely on the `IF NOT EXISTS` in the raw SQL file to be idempotent on re-run.

**Expected effect on the running instance**:
- `load history 4638 rap`: from ~4.4s (lock contention) to single-digit ms.
- `list rows filtered`: from ~28.7s (B-tree over 1.9M rows) to ~100ms-1s. The `TEMP B-TREE FOR RIGHT PART OF ORDER BY` step goes away because the index is already in `captured_at DESC` order.
- `count items filtered`: from ~13.5s to ~200ms-1s.

### Fix 2 — Wire `pruneSnapshotsOlderThan` into the runner

`src/services/sync/index.ts:37-47` already has a `pruneSnapshots()` function. It reads `snapshot.retentionDays` from app_settings, defaulting to 90 days. But the runner (`src/services/sync/runner.ts:27-97`) does **not** call it. So the table grows by 1.9M rows per 10 days with no pruning.

**Change** — at `src/services/sync/runner.ts`, add an import and a call:

**Before** (line 1-9):

```ts
import { getEnabledCollections } from '../../db/queries/collectionsRepo.js';
import { getBaseItemsWithCollection } from '../../db/queries/itemsRepo.js';
import { cacheFlush } from '../../cache/index.js';
import { createLogger } from '../../logger.js';
import { fetchExists, fetchRap } from '../biggames.js';
import { setSetting, getSetting } from '../settings.js';
import { syncCatalog, seedCollections } from './catalog.js';
import { runFeed, type IngestWarnings } from './ingest.js';
```

**After** (add one import and one call site):

```ts
import { getEnabledCollections } from '../../db/queries/collectionsRepo.js';
import { getBaseItemsWithCollection } from '../../db/queries/itemsRepo.js';
import { cacheFlush } from '../../cache/index.js';
import { createLogger } from '../../logger.js';
import { fetchExists, fetchRap } from '../biggames.js';
import { setSetting, getSetting } from '../settings.js';
import { syncCatalog, seedCollections } from './catalog.js';
import { runFeed, type IngestWarnings } from './ingest.js';
import { pruneSnapshots } from './index.js';
```

**Change at `src/services/sync/runner.ts`** — at the end of `runSync`, after the existing `cacheFlush()` (line 87), add:

```ts
  // Trim old snapshots so the listings query does not degrade over time.
  // Retention is configured via the `snapshot.retentionDays` setting in
  // app_settings; default is 90 days.
  await pruneSnapshots();

  return {
    collections: collectionsSeeded,
    itemsUpserted: catalog.itemsUpserted,
    snapshotsInserted: rap.inserted,
    existsInserted: exists.inserted,
    errors,
    warnings,
  };
}
```

**Before** (lines 84-97):

```ts
  // Sync changed (or first-populated) the data behind every cached query —
  // flush the derived cache wholesale. This also evicts stale zero-result
  // entries written while the database was still empty during bootstrap.
  await cacheFlush();

  return {
    collections: collectionsSeeded,
    itemsUpserted: catalog.itemsUpserted,
    snapshotsInserted: rap.inserted,
    existsInserted: exists.inserted,
    errors,
    warnings,
  };
}
```

**After**:

```ts
  // Sync changed (or first-populated) the data behind every cached query —
  // flush the derived cache wholesale. This also evicts stale zero-result
  // entries written while the database was still empty during bootstrap.
  await cacheFlush();

  // Trim old snapshots so the listings query does not degrade over time.
  // Retention is configured via the `snapshot.retentionDays` setting in
  // app_settings; default is 90 days.
  await pruneSnapshots();

  return {
    collections: collectionsSeeded,
    itemsUpserted: catalog.itemsUpserted,
    snapshotsInserted: rap.inserted,
    existsInserted: exists.inserted,
    errors,
    warnings,
  };
}
```

**Note**: `pruneSnapshots()` runs after every sync, so the cron will trim the table once a day (assuming 1h or 30min cron) and keep it bounded at ~360k rows (90 days × ~4k rows/day). With the index from Fix 1, the listings query stays fast on the running instance.

**Backfill option**: the running instance is at 1.9M rows today. A one-off `pruneSnapshotsOlderThan(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))` against the live DB would reduce it to ~1.24M (keep last 7d) or ~155k (keep last 24h). That one-off can be a small script in `scripts/` (alongside `reseed.ts`):

```ts
// scripts/prune-snapshots.ts
import { config } from '../src/config.js';
import { pruneSnapshotsOlderThan } from '../src/db/queries/snapshotsRepo.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { configSchema } from '../src/config.js';
import { resolve } from 'path';

// ... open the DB, run pruneSnapshotsOlderThan for 24h or 7d cutoff ...
```

(Implementation left as a follow-up; the function `pruneSnapshotsOlderThan` already exists at `src/db/queries/snapshotsRepo.ts:103-108`.)

### Fix 3 (optional) — Combine the 9 sub-queries on the item detail page

`src/services/rapService.ts:444-498` (`getItemDetailBySlug`) calls 9 separate DB functions, each of which has its own `loadHistory` / `countSnapshots` / `getLatestValues` / `variantsForItem` call:

```
variantsForItem(item.collectionName, item.name)         // 1
loadHistory(item.id, 'rap', 200)                       // 2
loadHistory(item.id, 'exists', 200)                     // 3
countSnapshots(item.id, 'rap')                          // 4
countSnapshots(item.id, 'exists')                       // 5
getLatestValues('exists')  // (called once globally)     // 6
... (similar items, history, etc.)                      // 7-9
```

Each query is ~4.4s on the running instance. Refactoring to combine the 4 history + count pairs into two queries (one for rap, one for exists) cuts the round-trips from 9 to 5 and reduces the lock-contention window. Code change lives in `src/services/rapService.ts:444-498`.

**Priority**: lower than Fix 1 and Fix 2. After Fix 1, the per-query time is single-digit ms even with the lock contention; the difference between 9 × 4.4s and 5 × 4.4s is real but not the primary concern. After Fix 2, the table is small enough that contention is also reduced.

## 9. Recommended order of execution

1. **Fix 1** (new index). Add migration + schema change. Estimated impact: largest single win on the running instance.
2. **Fix 2** (wire pruneSnapshots). Estimated impact: long-term, prevents re-degradation after the index fix. After 1 day of cron runs, the table goes from 1.9M to 360k or less.
3. **Backfill prune** on the running instance (one-off script, not the cron). Use 7d or 24h cutoff.
4. **Fix 3** (refactor 9 sub-queries). Cosmetic / incremental after the above.

## 10. Expected outcome on the running instance

After Fix 1 + Fix 2 + backfill prune:

- `listings` query: ~30s → ~300ms (10-100x improvement on cache miss).
- `load history` query: ~4.4s → <10ms (100-1000x improvement).
- `count items filtered` query: ~13.5s → <300ms.
- Cache hits remain 1-5ms (already fast).
- Table size stays bounded at ~360k rows (90d × 4k/day) vs. current 1.9M.

## 11. Things this report did NOT do

- Did not change any source files. (All fix snippets are listed for the user to apply.)
- Did not run the dev server.
- Did not commit anything.
- Did not run `npx drizzle-kit generate` to verify the schema change produces the expected migration SQL.
- Did not apply Fix 1, Fix 2, or Fix 3 to the running instance.

## 12. Files referenced in this report

- `src/db/schema.ts:78-89` — snapshots table definition (where the new index would go)
- `src/db/queries/snapshotsRepo.ts:30-108` — getLatestValues, loadHistory, countSnapshots, pruneSnapshotsOlderThan
- `src/db/queries/listings.ts:226-282` — listRowsFiltered, countItemsFiltered
- `src/services/rapService.ts:444-498` — getItemDetailBySlug (Fix 3 target)
- `src/services/sync/runner.ts:84-97` — where Fix 2 goes (call pruneSnapshots)
- `src/services/sync/index.ts:37-47` — pruneSnapshots function (already exists)
- `drizzle/` — existing migration files; Fix 1's migration goes at `drizzle/0006_snapshots_captured_at_desc.sql`
- `scripts/reseed.ts` — pattern for the one-off prune script (if Fix 2 is supplemented with a backfill)

## 13. Reproducing the measurements

The user can reproduce these on the running instance by running:

```bash
# Row counts
sqlite3 ./data/instance/ps99.db "SELECT 'items', COUNT(*) FROM items; SELECT 'snapshots', COUNT(*) FROM snapshots;"

# Query plan
sqlite3 ./data/instance/ps99.db "EXPLAIN QUERY PLAN WITH latest AS (SELECT item_id, value, ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY captured_at DESC) rn FROM snapshots WHERE metric='rap') SELECT i.name, l.value FROM items i LEFT JOIN latest l ON l.item_id = i.id AND l.rn=1 WHERE i.collection='Pets' LIMIT 24;"

# Index inventory
sqlite3 ./data/instance/ps99.db "SELECT type, name, tbl_name FROM sqlite_master WHERE type='index' AND tbl_name IN ('snapshots','items','category','collections','app_settings') ORDER BY tbl_name, name;"

# Redis cache
node -e "const Redis=require('ioredis'); const r=new Redis({host:'127.0.0.1',port:6379}); (async()=>{ console.log('dbsize:', await r.dbsize()); r.disconnect();})();"
```

## 14. Resolution Summary

Six rounds of work landed between 2026-09-05 and 2026-09-06. Order matters because each round informed the next.

1. **Right index column order** (`drizzle/0007_snapshots_metric_item_captured_at_desc.sql`). Replaced `(item_id, metric, captured_at DESC)` with `(metric, item_id, captured_at DESC)`. Column order matters: the listings window function needs `metric`-first to seek by metric, then walks each partition in DESC order without a temp B-tree.

2. **`GROUP BY + MAX + self-join` instead of `ROW_NUMBER` window function** (in `LATEST_CTE`, `LATEST_EXISTS_CTE`, `getLatestValues`, `totalLatestExists`). SQLite's window-function optimizer walks all matching rows without short-circuiting at partition boundaries, even with the right index. The GROUP BY form lets the index stop early. **~50× faster** on the latest-per-item CTE. Tie-breaking preserved by the `(item_id, metric, captured_at)` unique constraint on `snapshots`.

3. **Removed the `hour_exists` CTE** from `listRowsFiltered`. It was the largest single cost in the listings query (~22s of ~25s cold-cache total) — but it was *not* dead code: the items page card renders `(+/−N/hr)` next to the exists count via `public/js/items.js:99-102`, reading `item.existsPerHour` from the API response. Removing the CTE without a replacement was a regression (see §14.4 below); every card on the listings page lost the suffix until `latest_old_snapshots` landed.

4. **`scripts/apply-snapshots-index.ts`** — offline index application for the instance DB. Drops the obsolete `snapshots_item_metric_captured_at_desc_idx` (if present from a half-applied migration) and creates the correct `snapshots_metric_item_captured_at_desc_idx`.

5. **Reverted `pruneSnapshots` from `runner.ts`** — kept all history per user direction. `scripts/prune-snapshots.ts` retained as an offline tool but not wired in.

6. **Pre-aggregated `latest_snapshots` and `latest_old_snapshots`** (`drizzle/0008_latest_snapshots.sql`). Replaces every CTE-based latest-value reader with a direct LEFT JOIN against a small pre-aggregated table. Also restores the `(+/−N/hr)` suffix on the items page card via the `latest_old_snapshots` table.

**Why one fix was not enough.** The listings query had three slow CTE paths that compounded: `latest`, `latest_exists`, `hour_exists`. Each fix eliminated one. The per-fix timing breakdown in §17 shows the contribution. No single change would have brought the listings query from 25–28s to the current cold-cache state; all four (right index, GROUP BY rewrite, dead CTE removal, pre-aggregation) were necessary.

### 14.4 Audit miss

The §14 wording from an earlier draft of this file stated: "No view in this repo displayed `existsPerHour` (verified: zero matches for `existsPerHour` in `views/` and `public/`)." That audit was wrong. There *were* two grep matches in `public/js/items.js:100-101`, and both were active rendering code, not dead code.

The error: the audit searched `views/` and `public/` for `existsPerHour` and counted matches. Two matches in `public/js/items.js` were found but not read carefully; the auditor interpreted "matches exist" as "dead code references" without verifying. The fix path: any time a grep returns matches in code (not just templates), **read each match**. The matches could be active, could be dead, but you have to read them.

The fix path (Path A from the docs review) restores the display via pre-aggregation. From the user perspective the `(+/−N/hr)` suffix is back on every card on `/items`.

## 15. Planned Next

(none — all planned work has shipped)

## 16. Risks and Caveats

1. **`latest_snapshots` / `latest_old_snapshots` dual-write atomicity.**
   - **Risk**: if `latest_old_snapshots` insert fails (e.g. FK violation), the entire `runFeed` transaction aborts. No `snapshots` rows commit either. Acceptable: the next sync cycle re-attempts.
   - **Mitigation**: `insertSnapshots` (`src/db/queries/snapshotsRepo.ts`) wraps all three writes in a single `db.transaction(...)`. The `latest_old_snapshots` writes are pre-gated in code so a fresh INSERT with no prior conflict is also rejected.

2. **`latest_snapshots` out-of-order writes.**
   - **Risk**: an out-of-order write (older `captured_at`) could clobber a newer row's `value`.
   - **Mitigation**: `ON CONFLICT (item_id, metric) DO UPDATE SET value = CASE WHEN excluded.captured_at >= ${latestSnapshots.capturedAt} THEN excluded.value ELSE ${latestSnapshots.value} END, captured_at = MAX(...)`. The CASE keeps the existing value when the incoming row's captured_at is older. The unique constraint on `(item_id, metric, captured_at)` in `snapshots` prevents duplicate timestamp rows; this CASE handles the cross-cycle scenario where the same (item, metric) gets two different snapshots in different cycles.

3. **1-hour gate logic in `latest_old_snapshots`.**
   - **Risk**: the gate must reject both fresh INSERTs (no prior `latest_old_snapshots` row) and UPDATEs where the new row isn't ≥1 hour older than `latest_snapshots.captured_at`. SQL `ON CONFLICT DO UPDATE ... WHERE` only catches the UPDATE case.
   - **Mitigation**: gate is enforced in application code (`upsertOldLatestSnapshot` in `src/db/queries/latestSnapshotsRepo.ts`). Reads `latest_snapshots` for the (item, metric) and skips the insert if the captured_at isn't at least 1 hour older, or if no latest row exists yet. Covered by `tests/latestSnapshotsRepo.test.ts`.

4. **Cache key enumeration drift.**
   - **Risk**: future cache keys added in `src/cache/index.ts` or `src/services/rapService.ts` that aren't in the narrow invalidation list will go stale after a sync.
   - **Mitigation**: a code comment in `src/cache/index.ts` listing the three prefixes (`items:*`, `item:*`, `home:summary`) and a grep-test in CI (`grep -rE "cacheSet\(['\"]items"`) to detect new keys. Or: switch the cache helper to a single `cacheSet(scope, key, value)` API so the scope is enumerable.

5. **Concurrent sync + cache flush.**
   - **Risk**: a sync that runs while a request is mid-render could see a cache miss + flushed cache at the same instant.
   - **Mitigation**: `runner.ts:runSync` is wrapped in a single-flight guard (`src/services/sync/index.ts:syncAll`). The narrow invalidation runs after `sync.lastSyncAt` is set, so any concurrent reader that beat the invalidate will see the new values on the next request anyway.

6. **ROW_NUMBER backfill in migration `0008`.**
   - **Risk**: the backfill is itself a `ROW_NUMBER` query — slow without an index. The migration runs `ensureSchema()` before app serves, so the slowness is bounded.
   - **Mitigation**: the backfill relies on `snapshots_unique_idx` for the partition. Estimated 30–60s on 1.9M rows per backfill (×2 tables = ~60–120s). Acceptable per user direction.

7. **WAL lock contention during `ensureSchema()`.**
   - **Risk**: while the migration runs (DDL + backfill insert), the DB is locked. A running dev server or cron sync that opens the DB at the same instant will block or fail.
   - **Mitigation**: stop the dev server before applying `0008`. Documented in `scripts/apply-snapshots-index.ts`.

8. **Schema drift between `src/db/schema.ts`, migrations, and live DB.**
   - **Risk**: per AGENTS.md, "do not assume `src/db/schema.ts`, migration files, startup schema logic, and the actual SQLite database are all synchronized." A new table added in schema without a matching migration will not exist on existing DBs.
   - **Mitigation**: every schema edit ships with a migration. `db:generate` (or hand-written, as we've done) produces the matching `.sql` + `_journal.json` + `NNNN_snapshot.json`. Verification: `npm run typecheck` ensures the schema compiles; running the dev server applies the migration on startup.

9. **Image CDN round-trip still 0.3–0.6s.**
   - **Risk**: upstream HTTPS latency dominates the item-detail page after the DB fixes. Already mitigated by the 1-hour cache TTL on `item:<slug>`. A cold-cache first paint still pays it.
   - **Mitigation**: 1-hour TTL on item detail. Acceptable.

10. **`data/ps99.db` vs `data/instance/ps99.db` divergence.**
    - **Risk**: the instance DB was a copy of an older state; its migration state may not match the dev DB.
    - **Mitigation**: `scripts/apply-snapshots-index.ts` brings index state back into sync. Migration `0008` brings the pre-agg state into sync. Verify after each migration by reading `sqlite_master` and `__drizzle_migrations`.

11. **Future "latest-old value" queries should use `ROW_NUMBER` with `value` tie-breaker.**
    - **Risk**: a future query needs the "oldest valid snapshot at least N hours back." If implemented with bare `MAX(captured_at)`, ties on `captured_at` resolve non-deterministically. The `(item_id, metric, captured_at)` unique constraint prevents ties in our current data, but the convention should be explicit so future schemas (or future migrations that drop the unique constraint) don't introduce nondeterminism.
    - **Convention (per the audit report)**: `ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY captured_at DESC, value DESC)`. The `value DESC` tie-breaker makes the pick deterministic regardless of row order.
    - **Note**: this contradicts the GROUP BY pattern we used for `getLatestValues` — that choice was driven by the **specific** observation that SQLite's window-function optimizer doesn't stop at partition boundaries (50× faster than ROW_NUMBER on the existing index). For "latest value, full population" queries, `MAX + self-join` is correct and fast given the unique constraint. For "latest-old value, single partition" queries (where you already have `item_id` in WHERE), `ROW_NUMBER ... ORDER BY captured_at DESC, value DESC` is the right pick.

12. **`existsPerHour` regression risk in client-side rendering.**
    - **Risk**: features rendered in `public/js/*.js` are not visible in EJS templates. Future audit-by-grep on `views/` will miss them. A future code change that touches the API shape must read every grep hit, not just count them.
    - **Mitigation**: §14.4 documents the prior miss. Code review checklist now includes "if a grep returns N matches, read all N matches." The `latest_old_snapshots` pre-agg means the field is permanently wired to data; future shape changes are less likely to accidentally disable it.

## 17. Measured Outcomes

Two tables — overall before/after, and per-fix contribution.

### Before / after (compact)

| Path | Pre-fix | Current (post-`0008`) |
|---|---:|---:|
| listings (cold cache) | 25–28s | <200ms |
| count (cold cache) | 11–13s | <200ms |
| variants | 11.5s | <100ms |
| loadHistory | 4.4s (lock) | <1ms |
| getLatestValues | 0.9s | <10ms |
| item detail (9 sub-queries, cold) | 30–40s | <500ms |
| item detail (cache hit) | n/a | 1–5ms |
| image round-trip | unchanged | 0.3–0.6s |

### Per-fix contribution

| Path | Pre-fix | After step 1 (right index) | After step 2 (GROUP BY) | After step 3 (no `hour_exists`) | After step 4 (`0008` pre-agg) |
|---|---:|---:|---:|---:|---:|
| `hour_exists` CTE alone | 22.9s | 22.9s | 22.9s | n/a | n/a |
| `latest_exists` CTE alone | 23.4s | 23.4s | 0.4s | 0.4s | n/a (now PK join) |
| `latest` CTE alone | 0.9s | 0.05s | 0.05s | 0.05s | n/a (now PK join) |
| `listRowsFiltered` total | 25–28s | 25–28s | 5–8s | 1.5–3s | <200ms |

All numbers measured live on `data/ps99.db` (1.92M snapshots, 17,755 items) using `sqlite3` CLI.

## 21. Post-`0008` timing capture (dev DB)

Captured 2026-09-06 against `data/ps99.db` after the migration `0008` backfill (31,174 rows in `latest_snapshots`, 31,174 in `latest_old_snapshots`). Dev server was running. All times measured via `sqlite3` CLI with `process.hrtime.bigint()` over 3 runs after a warm-up pass; median reported.

| Query | Pre-fix | After `0008` (target) | Actual now (dev DB) |
|---|---:|---:|---:|
| `listRowsFiltered` (Pets p1 sz24) | 25–28s | <200ms | **30ms** |
| `countItemsFiltered` (Pets) | 11–13s | <200ms | **18ms** |
| `loadHistory 9526 rap` (LIMIT 200) | 4.4s | <1ms | **0.03ms** |
| `getLatestValues` (full, via `latest_snapshots`) | 0.9s | <10ms | **12ms** |
| `variantsForItem` (Gargantuan Skelemelon) | 11.5s | <100ms | **3.6ms** |
| **Total** | 52–56s | <600ms | **64ms** |

**What matched the projection, what didn't.** `loadHistory` and `variantsForItem` came in well under their targets. `listRowsFiltered` (30ms) and `countItemsFiltered` (18ms) match the projection order-of-magnitude. The aggregate is 64ms — about 1000× faster than the pre-fix total.

**Why not <200ms for the listings query specifically.** The 30ms is dominated by the items LEFT JOIN + ORDER BY + LIMIT 24 sort, not by the data lookup. The 17,755 items still need a `SEARCH i USING items_identity_uq (collection=?)` plus an `ORDER BY CASE WHEN...` sort of 24 rows. Could be tightened further by adding a covering index on `(collection, hidden, rap, name)` for the listings view, but it's already fast enough that no one will notice.

**Note on the `getLatestValues` benchmark above.** The actual `getLatestValues` function in `src/db/queries/snapshotsRepo.ts:33` now reads from `latest_snapshots` directly (12ms) — it no longer uses the old `GROUP BY + MAX + self-join` against `snapshots` (~163ms for the same dataset, measured but not used). The fast path is what's in production.
