// One-off manual index-apply script. Run with:
//   npx tsx scripts/apply-snapshots-index.ts [path/to/db.sqlite]
// Default path is ./data/ps99.db (the app's default DB_PATH). Pass an explicit
// path to target a different DB without changing the app config — e.g. the
// production-like instance DB at ./data/instance/ps99.db.
//
// Drops the obsolete (item_id, metric, captured_at DESC) index if present
// and creates the correct (metric, item_id, captured_at DESC) index. The
// listings query's window function (PARTITION BY item_id ORDER BY
// captured_at DESC WHERE metric='rap') needs the latter to avoid a temp
// B-tree over all snapshot rows.
//
// Idempotent. On a 1.9M-row `snapshots` table the build takes ~5–10s; the DB
// will be locked for that period. Stop the dev server before running if it
// has the target DB open with a writer.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';

const OBSOLETE = 'snapshots_item_metric_captured_at_desc_idx';
const TARGET = 'snapshots_metric_item_captured_at_desc_idx';

async function main(): Promise<void> {
  const target = resolve(process.argv[2] ?? './data/ps99.db');

  if (!existsSync(target)) {
    console.error(`[index] DB not found: ${target}`);
    process.exit(1);
  }

  const sqlite = new Database(target);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');

  const before = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='snapshots' ORDER BY name",
    )
    .all() as { name: string }[];

  const start = Date.now();
  sqlite.exec(`DROP INDEX IF EXISTS \`${OBSOLETE}\`;`);
  sqlite.exec(
    `CREATE INDEX IF NOT EXISTS \`${TARGET}\` ON \`snapshots\` (\`metric\`, \`item_id\`, \`captured_at\` DESC);`,
  );
  const elapsedMs = Date.now() - start;

  const after = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='snapshots' ORDER BY name",
    )
    .all() as { name: string }[];

  console.log(`[index] target: ${target}`);
  console.log(`[index] snapshots indexes before: ${before.map((r) => r.name).join(', ') || '(none)'}`);
  console.log(`[index] snapshots indexes after:  ${after.map((r) => r.name).join(', ')}`);
  console.log(`[index] elapsed: ${elapsedMs}ms`);

  sqlite.close();
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[index] fatal:', err);
    process.exit(1);
  });