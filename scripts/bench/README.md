# scripts/bench/

Cold-cache timing capture for the listings / count / history / variants
queries. Two scripts capture the same five queries in their pre-`0008` and
post-`0008` forms, against any DB. Used to produce the before/after
comparison in `ai/plans/database-query-performance.md` §17 (pre-fix) and
§21 (post-fix).

## Run

```bash
# post-`0008` (current). Default DB is the app's config.dbPath.
npx tsx scripts/bench/benchmark-queries-post-0008.ts

# pre-`0008` (window-function CTEs against `snapshots`). Use against a DB
# that has the (metric, item_id, captured_at DESC) index from migration 0007
# but no pre-agg tables — i.e. the state of data/instance/ps99.db before
# migration 0008 runs against it.
npx tsx scripts/bench/benchmark-queries-pre-0008.ts
```

Each script runs the 5 queries in the order:

| # | Query | What it tests |
|---|---|---|
| 1 | `listRowsFiltered` (Pets, p1 sz24) | Listings page main query |
| 2 | `countItemsFiltered` (Pets) | Listings count query |
| 3 | `loadHistory 9526 rap LIMIT 200` | Per-item history |
| 4 | `getLatestValues` (full, rap) | Latest-per-item map |
| 5 | `variantsForItem` (Gargantuan Skelemelon) | Item-detail variants |

Output: median of 3 timed passes after a warm-up pass. Total at the bottom.

## DB path

Resolution order:

1. `--db <path>` CLI flag, e.g.
   `npx tsx scripts/bench/benchmark-queries-post-0008.ts --db data/instance/ps99.db`.
2. `DB_PATH` env var, e.g.
   ```powershell
   $env:DB_PATH = "data\instance\ps99.db"
   npx tsx scripts/bench/benchmark-queries-post-0008.ts
   ```
3. The app's `config.dbPath` (Zod-validated, same default the running app uses).

The resolved path is printed in the output header. To compare pre-`0008`
vs post-`0008` against the same DB, set `DB_PATH` to the same value in
both invocations.

## Caveats

- **The pre-`0008` SQL is reconstructed.** The window-function form no
  longer exists in `src/db/queries/listings.ts`. The SQL in
  `benchmark-queries-pre-0008.ts` is a faithful copy of the pre-`0008`
  form (before the GROUP BY rewrite and the pre-agg migration), and the
  queries are still semantically correct against any DB. They ignore
  pre-agg tables entirely.

- **The pre-`0008` script skips the listings / count queries.** Those
  queries use `ROW_NUMBER() OVER (PARTITION BY ...)` window functions
  that scan all matching rows in `snapshots`. On a 1.9M-row DB, SQLite
  cannot be interrupted from JS, so the script would block for many
  minutes. The §17 "pre-fix" column measured these live (25-28s for
  listings, 11-13s for count). The pre-`0008` script runs the other 3
  queries (loadHistory, getLatestValues, variantsForItem) and reports
  the wall time for each.

- **Pre-`0008` is faster than the original §17 numbers.** The §17
  pre-fix column was measured with the *old* index
  `(item_id, metric, captured_at)`. Migration 0007 changed the index to
  `(metric, item_id, captured_at DESC)`. So pre-`0008` SQL against a DB
  with the new index is faster than the historical baseline.

- **Cold cache only.** The scripts measure DB query time, not the
  full request path (HTTP, EJS render, image CDN round-trip). The §21
  numbers reflect this scope. Cache hits are sub-ms and not measured
  here.

- **No app-side cache invalidation.** The scripts read from SQLite
  directly via `better-sqlite3`. They do not exercise the Redis cache
  or the Express request handlers.

## Adding new bench scripts

Add another `benchmark-<name>.ts` file in this directory. Import the
shared helpers from `./_lib.js`. Follow the same header/footer format
(`logDbHeader()` at the top, sum-of-medians at the bottom) so output is
diffable across scripts.
