// Shared helpers for the bench scripts. Not part of the TypeScript program
// or the build; imported only by scripts in this directory.

import { config } from '../../src/config.js';
import { sqlite, ensureSchema } from '../../src/db/client.js';

function parseDbFlag(): string | null {
  const i = process.argv.indexOf('--db');
  if (i === -1 || i + 1 >= process.argv.length) return null;
  return process.argv[i + 1];
}

// Resolve the DB path. Order:
//   1. --db <path> CLI flag (most explicit; useful for ad-hoc captures).
//   2. DB_PATH env var (set by the calling shell).
//   3. config.dbPath (Zod-validated; same default the running app uses).
export function resolveDbPath(): string {
  return (
    parseDbFlag() ??
    process.env.DB_PATH ??
    config.dbPath
  );
}

export interface BenchResult {
  label: string;
  medianMs: number;
  runs: number[];
}

// Run a SQL string and report median time over `runs` passes (default 3),
// after one warm-up pass. Caller opens the DB via openDb() so the same
// connection is reused across all queries in a single bench run.
export function bench(label: string, sql: string, runs = 3): BenchResult {
  const stmt = sqlite.prepare(sql);
  stmt.all(); // warm-up
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = process.hrtime.bigint();
    stmt.all();
    const end = process.hrtime.bigint();
    times.push(Number(end - start) / 1e6);
  }
  times.sort((a, b) => a - b);
  return { label, medianMs: times[Math.floor(times.length / 2)], runs: times };
}

// Open the DB and apply pending migrations so the bench queries run against
// the current schema. Closes on process exit.
export function openDb(): void {
  ensureSchema();
}

export function closeDb(): void {
  sqlite.close();
}

export function logDbHeader(): void {
  const dbPath = resolveDbPath();
  const items = sqlite.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number };
  const snapshots = sqlite.prepare('SELECT COUNT(*) AS n FROM snapshots').get() as { n: number };
  const latestSnapshots = sqlite
    .prepare('SELECT COUNT(*) AS n FROM latest_snapshots')
    .get() as { n: number };
  const latestOldSnapshots = sqlite
    .prepare('SELECT COUNT(*) AS n FROM latest_old_snapshots')
    .get() as { n: number };
  const indexes = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='snapshots' ORDER BY name",
    )
    .all() as { name: string }[];

  console.log(`DB: ${dbPath}`);
  console.log(`items: ${items.n}`);
  console.log(`snapshots: ${snapshots.n}`);
  console.log(`latest_snapshots: ${latestSnapshots.n}`);
  console.log(`latest_old_snapshots: ${latestOldSnapshots.n}`);
  console.log(`snapshots indexes: ${indexes.map((i) => i.name).join(', ')}`);
}