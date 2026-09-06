// One-off manual prune script. Run with: npx tsx scripts/prune-snapshots.ts [--days N]
// Deletes snapshots older than N days (default 7) from the configured DB.
// Used to backfill the running instance that accumulated ~1.9M rows without
// any retention. Safe to re-run; idempotent. Reads DB_PATH from env (same as
// the app) and connects to the live DB without going through the migrate
// step. Pair with `npm run dev` paused (or any active reader/writer paused).

import { lt } from 'drizzle-orm';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { snapshots } from '../src/db/schema.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let days = 90;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--days' && i + 1 < args.length) {
      const n = Number(args[i + 1]);
      if (!Number.isFinite(n) || n <= 0) {
        console.error(`[prune] invalid --days value: ${args[i + 1]}`);
        process.exit(1);
      }
      days = n;
    }
  }

  const { config } = await import('../src/config.js');
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  console.log(`[prune] DB_PATH: ${config.dbPath}`);
  console.log(`[prune] cutoff: ${cutoff.toISOString()} (keep last ${days} days)`);

  const sqlite = new Database(config.dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite);

  const before = sqlite
    .prepare('SELECT COUNT(*) AS n FROM snapshots')
    .get() as { n: number };

  const start = Date.now();
  const result = db.delete(snapshots).where(lt(snapshots.capturedAt, cutoff)).run();
  const elapsedMs = Date.now() - start;

  const after = sqlite
    .prepare('SELECT COUNT(*) AS n FROM snapshots')
    .get() as { n: number };

  console.log(
    `[prune] deleted ${result.changes} rows in ${elapsedMs}ms (before=${before.n}, after=${after.n})`,
  );

  sqlite.close();
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[prune] fatal:', err);
    process.exit(1);
  });