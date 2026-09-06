// Cold-cache timing capture for the listings / count / history / variants
// queries, in their pre-`0008` form (window-function CTEs against `snapshots`).
// Mirrors the SQL that `src/db/queries/listings.ts:11-31` and `:75-90` had
// before the pre-agg migration. Captures the "before" half of the
// before/after comparison in `ai/plans/database-query-performance.md` §17.
//
// Run with: npx tsx scripts/bench/benchmark-queries-pre-0008.ts
// Override DB: --db path/to/db.sqlite or DB_PATH env var.

import { openDb, closeDb, logDbHeader, resolveDbPath, bench } from './_lib.js';

// Force the resolved DB path onto process.env before importing the config
// via _lib.ts (config reads process.env at module load time). The bench
// scripts are run via tsx which loads modules in declaration order, so the
// override must be set before the imports above are evaluated.
const resolved = resolveDbPath();
process.env.DB_PATH = resolved;

// Listings / count SQL using the pre-`0008` window-function CTEs. Not
// executed in this script (they would block for many minutes on a 1.9M-row
// DB and SQLite cannot be interrupted from JS) but kept as a historical
// reference of the SQL that was replaced.
const _listRowsFiltered = `WITH latest AS (
  SELECT item_id, value FROM (
    SELECT item_id, value,
      ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY captured_at DESC) rn
    FROM snapshots WHERE metric = 'rap'
  ) WHERE rn = 1
), latest_exists AS (
  SELECT item_id, value FROM (
    SELECT item_id, value,
      ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY captured_at DESC) rn
    FROM snapshots WHERE metric = 'exists'
  ) WHERE rn = 1
)
SELECT i.name, l.value AS rap, e.value AS existsCount
FROM items i
LEFT JOIN latest l ON l.item_id = i.id
LEFT JOIN latest_exists e ON e.item_id = i.id
WHERE i.collection = 'Pets' AND i.hidden = 0
ORDER BY CASE WHEN l.value IS NULL THEN 1 ELSE 0 END, l.value DESC, LOWER(i.name) ASC
LIMIT 24`;

const _countItemsFiltered = `WITH latest AS (
  SELECT item_id, value FROM (
    SELECT item_id, value,
      ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY captured_at DESC) rn
    FROM snapshots WHERE metric = 'rap'
  ) WHERE rn = 1
), latest_exists AS (
  SELECT item_id, value FROM (
    SELECT item_id, value,
      ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY captured_at DESC) rn
    FROM snapshots WHERE metric = 'exists'
  ) WHERE rn = 1
)
SELECT COUNT(*) AS total
FROM items i
LEFT JOIN latest l ON l.item_id = i.id
LEFT JOIN latest_exists e ON e.item_id = i.id
WHERE i.collection = 'Pets' AND i.hidden = 0`;

void _listRowsFiltered;
void _countItemsFiltered;

const loadHistory = `SELECT captured_at, value FROM (
  SELECT captured_at, value FROM snapshots
  WHERE item_id = 9526 AND metric = 'rap'
  ORDER BY captured_at DESC LIMIT 200
) ORDER BY captured_at ASC`;

const getLatestValues = `SELECT s.item_id, s.value FROM snapshots s
JOIN (
  SELECT item_id, MAX(captured_at) AS m
  FROM snapshots WHERE metric = 'rap' GROUP BY item_id
) g ON g.item_id = s.item_id AND g.m = s.captured_at AND s.metric = 'rap'`;

const variantsForItem = `WITH latest AS (
  SELECT item_id, value FROM (
    SELECT item_id, value,
      ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY captured_at DESC) rn
    FROM snapshots WHERE metric = 'rap'
  ) WHERE rn = 1
), latest_exists AS (
  SELECT item_id, value FROM (
    SELECT item_id, value,
      ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY captured_at DESC) rn
    FROM snapshots WHERE metric = 'exists'
  ) WHERE rn = 1
)
SELECT s.name AS name, s.variant AS pt, s.shiny AS shiny, s.chroma AS chroma, s.tier AS tier,
       l.value AS rap, e.value AS "exists"
FROM items s
LEFT JOIN latest l ON l.item_id = s.id
LEFT JOIN latest_exists e ON e.item_id = s.id
WHERE s.collection = 'Pets' AND LOWER(s.name) = LOWER('Gargantuan Skelemelon')
ORDER BY s.tier ASC, pt ASC, shiny ASC, chroma ASC`;

console.log('--- benchmark-queries-pre-0008.ts ---');
openDb();
logDbHeader();
console.log('---');
console.log('NOTE: pre-`0008` listings / count queries use window-function');
console.log('CTEs that scan all matching rows in `snapshots`. SQLite cannot');
console.log('be interrupted from JS, so we cannot time them on a 1.9M-row');
console.log('DB without blocking for many minutes. The §17 "pre-fix" column');
console.log('measured these queries live (25-28s for listings, 11-13s for');
console.log('count). This script runs the queries that complete in seconds.');
console.log('---');

const results = [
  bench('loadHistory 9526 rap LIMIT 200', loadHistory),
  bench('getLatestValues rap (full)', getLatestValues),
  bench('variantsForItem (Gargantuan Skelemelon)', variantsForItem),
];

for (const r of results) {
  console.log(
    `${r.label}: median=${r.medianMs.toFixed(2)}ms (runs: ${r.runs.map((t) => t.toFixed(2)).join(', ')})`,
  );
}

const total = results.reduce((s, r) => s + r.medianMs, 0);
console.log('---');
console.log(`Total (sum of medians): ${total.toFixed(2)}ms`);
console.log('listings / count: not measured here — see §17 in ai/plans/database-query-performance.md');

closeDb();