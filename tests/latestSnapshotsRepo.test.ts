import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.DB_PATH = join(tmpdir(), `ps99-latest-snapshots-test-${Date.now()}-${process.pid}.db`);

type ClientModule = typeof import('../src/db/client.js');
type SchemaModule = typeof import('../src/db/schema.js');
type LatestRepoModule = typeof import('../src/db/queries/latestSnapshotsRepo.js');

let client: ClientModule;
let schema: SchemaModule;
let repo: LatestRepoModule;

const NOW = 1_700_000_000_000;
const sec = (ms: number): number => Math.floor(ms / 1000);

beforeAll(async () => {
  client = await import('../src/db/client.js');
  client.ensureSchema();
  schema = await import('../src/db/schema.js');
  repo = await import('../src/db/queries/latestSnapshotsRepo.js');
});

afterAll(async () => {
  client?.sqlite.close();
  await rm(process.env.DB_PATH!, { force: true });
  await rm(`${process.env.DB_PATH!}-wal`, { force: true });
  await rm(`${process.env.DB_PATH!}-shm`, { force: true });
});

const ts = (v: number | Date | null | undefined): number => {
  if (v === null || v === undefined) throw new Error('expected a value');
  return v instanceof Date ? Math.floor(v.getTime() / 1000) : v;
};

describe('latestSnapshotsRepo', () => {
  let itemId: number;
  let otherItemId: number;

  beforeAll(async () => {
    await client.db.insert(schema.collections).values({ name: 'Pets', enabled: true });
    const itemsRepo = await import('../src/db/queries/itemsRepo.js');
    itemId = await itemsRepo.upsertItem({ collectionName: 'Pets', name: 'LatestestPet' });
    otherItemId = await itemsRepo.upsertItem({ collectionName: 'Pets', name: 'OtherPet' });
  });

  describe('upsertLatestSnapshot', () => {
    it('writes and reads back', async () => {
      await repo.upsertLatestSnapshot(itemId, 'rap', 100, new Date(sec(NOW) * 1000));
      const row = await repo.getLatestValue(itemId, 'rap');
      expect(row).not.toBeNull();
      expect(row?.value).toBe(100);
      expect(ts(row?.captured_at)).toBe(sec(NOW));
    });

    it('overwrites on newer captured_at', async () => {
      await repo.upsertLatestSnapshot(itemId, 'exists', 5, new Date(sec(NOW) * 1000));
      await repo.upsertLatestSnapshot(
        itemId,
        'exists',
        8,
        new Date(sec(NOW + 5000) * 1000),
      );
      const row = await repo.getLatestValue(itemId, 'exists');
      expect(row?.value).toBe(8);
      expect(ts(row?.captured_at)).toBe(sec(NOW + 5000));
    });

    it('does not overwrite on older captured_at (out-of-order write)', async () => {
      await repo.upsertLatestSnapshot(itemId, 'rap', 200, new Date(sec(NOW + 10000) * 1000));
      await repo.upsertLatestSnapshot(itemId, 'rap', 99, new Date(sec(NOW) * 1000));
      const row = await repo.getLatestValue(itemId, 'rap');
      expect(row?.value).toBe(200);
      expect(ts(row?.captured_at)).toBe(sec(NOW + 10000));
    });
  });

  describe('upsertOldLatestSnapshot (1-hour gate)', () => {
    it('is a no-op when latest_snapshots has no row yet', async () => {
      await repo.upsertOldLatestSnapshot(
        otherItemId,
        'rap',
        50,
        new Date(sec(NOW) * 1000),
      );
      const row = await repo.getOldLatestValue(otherItemId, 'rap');
      expect(row).toBeNull();
    });

    it('commits when new captured_at is at least 1 hour older than latest', async () => {
      // Use a fresh (item, metric) so latest_snapshots has no entry yet.
      const itemsRepo = await import('../src/db/queries/itemsRepo.js');
      const id = await itemsRepo.upsertItem({ collectionName: 'Pets', name: 'GatePass1' });
      await repo.upsertLatestSnapshot(id, 'exists', 100, new Date(sec(NOW) * 1000));
      await repo.upsertOldLatestSnapshot(
        id,
        'exists',
        80,
        new Date((sec(NOW) - 7200) * 1000),
      );
      const row = await repo.getOldLatestValue(id, 'exists');
      expect(row?.value).toBe(80);
      expect(ts(row?.captured_at)).toBe(sec(NOW) - 7200);
    });

    it('does not commit when new captured_at is within 1 hour of latest', async () => {
      const itemsRepo = await import('../src/db/queries/itemsRepo.js');
      const id = await itemsRepo.upsertItem({ collectionName: 'Pets', name: 'GateReject1' });
      await repo.upsertLatestSnapshot(id, 'exists', 100, new Date((sec(NOW) + 60000) * 1000));
      // No prior latest_old_snapshots row — gate must still reject the INSERT.
      await repo.upsertOldLatestSnapshot(
        id,
        'exists',
        999,
        new Date((sec(NOW) + 60000 - 1800) * 1000),
      );
      const after = await repo.getOldLatestValue(id, 'exists');
      expect(after).toBeNull();
    });

    it('updates when a newer "old" snapshot arrives that is still ≥1h behind latest', async () => {
      const itemsRepo = await import('../src/db/queries/itemsRepo.js');
      const id = await itemsRepo.upsertItem({ collectionName: 'Pets', name: 'GateUpdate1' });
      await repo.upsertLatestSnapshot(id, 'rap', 200, new Date((sec(NOW) + 100000) * 1000));
      await repo.upsertOldLatestSnapshot(
        id,
        'rap',
        50,
        new Date((sec(NOW) + 100000 - 7200) * 1000),
      );
      await repo.upsertOldLatestSnapshot(
        id,
        'rap',
        60,
        new Date((sec(NOW) + 100000 - 5400) * 1000),
      );
      const row = await repo.getOldLatestValue(id, 'rap');
      expect(row?.value).toBe(60);
      expect(ts(row?.captured_at)).toBe(sec(NOW) + 100000 - 5400);
    });
  });

  describe('upsertLatestSnapshotsBatch (dual-write inside one transaction)', () => {
    it('writes to both tables and gates the old table', async () => {
      const itemsRepo = await import('../src/db/queries/itemsRepo.js');
      const batchItemId = await itemsRepo.upsertItem({ collectionName: 'Pets', name: 'BatchPet' });
      const t = sec(NOW) + 200000;
      await repo.upsertLatestSnapshot(batchItemId, 'exists', 1000, new Date(t * 1000));
      await repo.upsertLatestSnapshotsBatch([
        {
          itemId: batchItemId,
          metric: 'exists',
          value: 900,
          capturedAt: new Date((t - 7200) * 1000),
        },
      ]);
      const latest = await repo.getLatestValue(batchItemId, 'exists');
      const oldLatest = await repo.getOldLatestValue(batchItemId, 'exists');
      expect(latest?.value).toBe(1000);
      expect(oldLatest?.value).toBe(900);
      expect(ts(oldLatest?.captured_at)).toBe(t - 7200);
    });
  });
});