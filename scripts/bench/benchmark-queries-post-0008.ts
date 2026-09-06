// Cold-cache timing capture for the listings / count / history / variants
// queries, in their post-`0008` form (direct LEFT JOINs against
// `latest_snapshots` and `latest_old_snapshots`). Mirrors the SQL that
// `src/db/queries/listings.ts:9-19` and `:226-237` and
// `src/db/queries/snapshotsRepo.ts:33-44` use today. Captures the "after"
// half of the before/after comparison in
// `ai/plans/database-query-performance.md` §17 / §21.
//
// Run with: npx tsx scripts/bench/benchmark-queries-post-0008.ts
// Override DB: --db path/to/db.sqlite or DB_PATH env var.

import { openDb, closeDb, logDbHeader, bench, resolveDbPath } from './_lib.js';

const resolved = resolveDbPath();
process.env.DB_PATH = resolved;

const listRowsFiltered = `SELECT i.name, l_rap.value AS rap, l_exists.value AS existsCount
FROM items i
LEFT JOIN latest_snapshots l_rap ON l_rap.item_id = i.id AND l_rap.metric = 'rap'
LEFT JOIN latest_snapshots l_exists ON l_exists.item_id = i.id AND l_exists.metric = 'exists'
LEFT JOIN latest_old_snapshots o_exists ON o_exists.item_id = i.id AND o_exists.metric = 'exists'
WHERE i.collection = 'Pets' AND i.hidden = 0
ORDER BY CASE WHEN l_rap.value IS NULL THEN 1 ELSE 0 END, l_rap.value DESC, LOWER(i.name) ASC
LIMIT 24`;

const countItemsFiltered = `SELECT COUNT(*) AS total
FROM items i
LEFT JOIN latest_snapshots l_rap ON l_rap.item_id = i.id AND l_rap.metric = 'rap'
LEFT JOIN latest_snapshots l_exists ON l_exists.item_id = i.id AND l_exists.metric = 'exists'
WHERE i.collection = 'Pets' AND i.hidden = 0`;

const loadHistory = `SELECT captured_at, value FROM (
  SELECT captured_at, value FROM snapshots
  WHERE item_id = 9526 AND metric = 'rap'
  ORDER BY captured_at DESC LIMIT 200
) ORDER BY captured_at ASC`;

const getLatestValues = `SELECT item_id, value FROM latest_snapshots WHERE metric = 'rap'`;

const variantsForItem = `SELECT s.name AS name, s.variant AS pt, s.shiny AS shiny, s.chroma AS chroma, s.tier AS tier,
       l_rap.value AS rap, l_exists.value AS "exists"
FROM items s
LEFT JOIN latest_snapshots l_rap ON l_rap.item_id = s.id AND l_rap.metric = 'rap'
LEFT JOIN latest_snapshots l_exists ON l_exists.item_id = s.id AND l_exists.metric = 'exists'
WHERE s.collection = 'Pets' AND LOWER(s.name) = LOWER('Gargantuan Skelemelon')
ORDER BY s.tier ASC, pt ASC, shiny ASC, chroma ASC`;

console.log('--- benchmark-queries-post-0008.ts ---');
openDb();
logDbHeader();
console.log('---');

const results = [
  bench('listRowsFiltered (Pets p1 sz24)', listRowsFiltered),
  bench('countItemsFiltered (Pets)', countItemsFiltered),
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

closeDb();