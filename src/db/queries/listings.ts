import { sql } from 'drizzle-orm';
import { db } from '../client.js';
import { findItemByNameLower, type ItemRow } from './itemsRepo.js';
import { loadHistory, type Metric } from './snapshotsRepo.js';
import { latestSnapshots } from '../schema.js';
import { createLogger } from '../../logger.js';

const log = createLogger({ namespace: 'db.listings' });

// Reusable JOIN fragments against the pre-aggregated latest_snapshots /
// latest_old_snapshots tables. Replaces the previous LATEST_CTE /
// LATEST_EXISTS_CTE window-function + GROUP BY aggregations. The tables are
// one row per (item_id, metric), populated by runFeed in the same
// transaction as snapshots inserts.
//
// l_rap    — latest rap value per item
// l_exists — latest exists value per item
// o_exists — latest exists value whose captured_at is at least 1 hour older
//            than the matching l_exists row (gated by ingest's ON CONFLICT
//            DO UPDATE WHERE clause)
const LATEST_JOINS = sql`
  LEFT JOIN latest_snapshots l_rap    ON l_rap.item_id    = i.id AND l_rap.metric    = 'rap'
  LEFT JOIN latest_snapshots l_exists ON l_exists.item_id = i.id AND l_exists.metric = 'exists'
  LEFT JOIN latest_old_snapshots o_exists ON o_exists.item_id = i.id AND o_exists.metric = 'exists'
`;

// Same joins but with the items table aliased to `s` for the variants
// query, which joins variants of an item back to themselves.
const LATEST_JOINS_SELF = sql`
  LEFT JOIN latest_snapshots l_rap    ON l_rap.item_id    = s.id AND l_rap.metric    = 'rap'
  LEFT JOIN latest_snapshots l_exists ON l_exists.item_id = s.id AND l_exists.metric = 'exists'
`;

function itemKeyExpr(): ReturnType<typeof sql> {
  return sql`i.name || CASE i.variant WHEN 1 THEN ':golden' WHEN 2 THEN ':rainbow' ELSE '' END || CASE WHEN i.shiny = 1 THEN ':shiny' ELSE '' END`;
}

export interface RawListRow {
  name: string;
  displayName: string;
  category: string | null;
  collectionName: string;
  itemKey: string;
  rap: number | null;
  pt: number;
  shiny: number;
}

export interface RawVariantRow {
  name: string;
  displayName: string | null;
  slug: string | null;
  pt: number;
  shiny: number;
  chroma: number;
  tier: number;
  rap: number | null;
  exists: number | null;
}

export type SortKey =
  | 'rap_desc'
  | 'rap_asc'
  | 'name_asc'
  | 'name_desc'
  | 'copies_desc'
  | 'copies_asc'
  | 'newest'
  | 'oldest';

export type ShinyFilter = 'all' | 'no' | 'yes';
export type PtFilter = 'all' | 'regular' | 'golden' | 'rainbow';
export type ExistsRange = 'all' | 'lt100' | 'lt1k' | 'lt5k' | 'gt100' | 'gt1k' | 'gt10k' | 'gt100k';

export interface FilteredListRowsParams {
  q: string;
  sort: SortKey;
  shiny: ShinyFilter;
  pt: PtFilter;
  category: string;
  collection: string;
  existsRange: ExistsRange;
  showRapZero: boolean;
  showExistsZero: boolean;
  hidePets: boolean;
  page: number;
  pageSize: number;
}

export interface RawFilteredRow {
  name: string;
  displayName: string | null ;
  slug: string | null;
  category: string | null;
  categoryName: string | null;
  collectionName: string;
  itemKey: string;
  imageId: number | null;
  rap: number | null;
  pt: number;
  shiny: number;
  existsCount: number | null;
  existsPerHour: number | null;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function buildFilteredWhere(params: FilteredListRowsParams): ReturnType<typeof sql> {
  const clauses: ReturnType<typeof sql>[] = [];

  if (params.q.length > 0) {
    clauses.push(sql`LOWER(i.name) LIKE ${`%${escapeLike(params.q.toLowerCase())}%`}`);
  }
  if (params.shiny === 'no') {
    clauses.push(sql`i.shiny = 0`);
  } else if (params.shiny === 'yes') {
    clauses.push(sql`i.shiny = 1`);
  }
  if (params.pt === 'regular') {
    clauses.push(sql`i.variant = 0`);
  } else if (params.pt === 'golden') {
    clauses.push(sql`i.variant = 1`);
  } else if (params.pt === 'rainbow') {
    clauses.push(sql`i.variant = 2`);
  }
  if (params.category !== 'all') {
    if (params.category === 'huge') clauses.push(sql`i.huge = 1`);
    else if (params.category === 'titanic') clauses.push(sql`i.titanic = 1`);
    else if (params.category === 'gargantuan') clauses.push(sql`i.gargantuan = 1`);
  }
  if (params.collection !== 'all') {
    clauses.push(sql`i.collection = ${params.collection}`);
  }

  const rangeSql: Record<Exclude<ExistsRange, 'all'>, ReturnType<typeof sql>> = {
    lt100: sql`l_exists.value < 100`,
    lt1k: sql`l_exists.value < 1000`,
    lt5k: sql`l_exists.value < 5000`,
    gt100: sql`l_exists.value > 100`,
    gt1k: sql`l_exists.value > 1000`,
    gt10k: sql`l_exists.value > 10000`,
    gt100k: sql`l_exists.value > 100000`,
  };
  if (params.existsRange !== 'all') {
    clauses.push(rangeSql[params.existsRange]);
  }
  if (!params.showRapZero) {
    clauses.push(sql`(l_rap.value IS NOT NULL AND l_rap.value > 0)`);
  }
  if (!params.showExistsZero) {
    clauses.push(sql`(l_exists.value IS NOT NULL AND l_exists.value > 0)`);
  }
  if (params.hidePets) {
    clauses.push(sql`i.collection != 'Pets'`);
  }

  // Items in hidden categories (non-exclusive eggs, event categories) are
  // excluded from listings — UNLESS they carry market data: several event
  // items have rap/exists and those stay visible (owner rule). Individually
  // hidden items (i.hidden) are always excluded.
  clauses.push(sql`NOT (
    EXISTS (
      SELECT 1 FROM category cg WHERE cg.name = i."categoryName" AND cg.hidden = 1
    )
    AND NOT EXISTS (
      SELECT 1 FROM snapshots s WHERE s.item_id = i.id
    )
  )`);
  clauses.push(sql`i.hidden = 0`);
  return sql` WHERE ${sql.join(clauses, sql` AND `)}`;
}

function buildFilteredOrderBy(sort: SortKey): ReturnType<typeof sql> {
  switch (sort) {
    case 'rap_desc':
      return sql` ORDER BY CASE WHEN l_rap.value IS NULL THEN 1 ELSE 0 END, l_rap.value DESC, LOWER(i.name) ASC`;
    case 'rap_asc':
      return sql` ORDER BY CASE WHEN l_rap.value IS NULL THEN 1 ELSE 0 END, l_rap.value ASC, LOWER(i.name) ASC`;
    case 'name_asc':
      return sql` ORDER BY LOWER(i.name) ASC`;
    case 'name_desc':
      return sql` ORDER BY LOWER(i.name) DESC`;
    case 'copies_desc':
      return sql` ORDER BY CASE WHEN l_exists.value IS NULL THEN 1 ELSE 0 END, l_exists.value DESC, LOWER(i.name) ASC`;
    case 'copies_asc':
      return sql` ORDER BY CASE WHEN l_exists.value IS NULL THEN 1 ELSE 0 END, l_exists.value ASC, LOWER(i.name) ASC`;
    case 'newest':
      return sql` ORDER BY i."createdAt" DESC`;
    case 'oldest':
      return sql` ORDER BY i."createdAt" ASC`;
  }
}

export function deriveCategory(
  huge: number | boolean,
  titanic: number | boolean,
  gargantuan: number | boolean,
): string | null {
  if (Number(titanic)) return 'Titanic';
  if (Number(gargantuan)) return 'Gargantuan';
  if (Number(huge)) return 'Huge';
  return null;
}

export async function listRowsFiltered(
  params: FilteredListRowsParams,
): Promise<RawFilteredRow[]> {
  return log.timerFn(
    `list rows filtered ${params.sort} p${params.page} sz${params.pageSize}`,
    async () => {
      const where = buildFilteredWhere(params);
      const orderBy = buildFilteredOrderBy(params.sort);
      const offset = (params.page - 1) * params.pageSize;

      const rows = (await db.all<Omit<RawFilteredRow, 'category' | 'existsPerHour'> & {
        huge: number;
        titanic: number;
        gargantuan: number;
        imageId: number | null;
        oldExistsValue: number | null;
        oldExistsAt: number | null;
        newExistsAt: number | null;
      }>(sql`SELECT i.name, i."displayName" AS displayName, i.slug AS slug, i.imageId AS imageId,
               i.huge, i.titanic, i.gargantuan,
               i.collection AS collectionName, i."categoryName" AS categoryName,
               ${itemKeyExpr()} AS itemKey,
               l_rap.value AS rap, i.variant AS pt, i.shiny AS shiny,
               l_exists.value AS existsCount,
               o_exists.value AS oldExistsValue,
               o_exists.captured_at AS oldExistsAt,
               l_exists.captured_at AS newExistsAt
        FROM items i${LATEST_JOINS}${where}${orderBy}
        LIMIT ${params.pageSize} OFFSET ${offset}`)) as unknown as (RawFilteredRow & {
        huge: number;
        titanic: number;
        gargantuan: number;
        oldExistsValue: number | null;
        oldExistsAt: number | null;
        newExistsAt: number | null;
      })[];
      for (const row of rows) {
        row.category = deriveCategory(row.huge, row.titanic, row.gargantuan);
        // Restore the (+/-N/hr) suffix on the items page card
        // (public/js/items.js:99-102). Reads the 1-hour-old exists value from
        // latest_old_snapshots and divides by elapsed hours. Null when no
        // "old" row exists yet (item is <1h old) or when the gap is too small
        // to be meaningful.
        if (
          row.existsCount !== null &&
          row.oldExistsValue !== null &&
          row.oldExistsAt !== null &&
          row.newExistsAt !== null &&
          row.newExistsAt - row.oldExistsAt >= 600
        ) {
          const hours = (row.newExistsAt - row.oldExistsAt) / 3600;
          row.existsPerHour = Math.round((row.existsCount - row.oldExistsValue) / hours);
        } else {
          row.existsPerHour = null;
        }
      }
      return rows;
    },
    'debug',
  );
}

export async function countItemsFiltered(params: FilteredListRowsParams): Promise<number> {
  return log.timerFn(
    `count items filtered ${params.sort} p${params.page} sz${params.pageSize}`,
    async () => {
      const where = buildFilteredWhere(params);
      const rows = (await db.all<{ total: number }>(sql`SELECT COUNT(*) AS total
        FROM items i${LATEST_JOINS}${where}`)) as {
        total: number;
      }[];
      return rows[0]?.total ?? 0;
    },
    'debug',
  );
}

export interface ListRowsParams {
  search: string;
  sort: 'name' | 'rap';
  order: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

export async function listRowsRaw(params: ListRowsParams): Promise<RawListRow[]> {
  return log.timerFn(
    `list rows raw ${params.sort} ${params.order} p${params.page} sz${params.pageSize}`,
    async () => {
      const where =
        params.search.length > 0
          ? sql` WHERE LOWER(i.name) LIKE ${`%${escapeLike(params.search)}%`}`
          : sql``;

      const orderBy =
        params.sort === 'name'
          ? sql` ORDER BY LOWER(i.name) ${sql.raw(params.order)}`
          : sql` ORDER BY l_rap.value ${sql.raw(params.order)}, LOWER(i.name) ASC`;

      const offset = (params.page - 1) * params.pageSize;

      const rows = (await db.all<Omit<RawListRow, 'category'> & { huge: number; titanic: number; gargantuan: number }>(sql`
        SELECT i.name, i."displayName" AS displayName, i.huge, i.titanic, i.gargantuan, i.collection AS collectionName,
               ${itemKeyExpr()} AS itemKey,
               l_rap.value AS rap, i.variant AS pt, i.shiny AS shiny
        FROM items i
        LEFT JOIN latest_snapshots l_rap ON l_rap.item_id = i.id AND l_rap.metric = 'rap'${where}${orderBy}
        LIMIT ${params.pageSize} OFFSET ${offset}`)) as unknown as RawListRow[];
      for (const row of rows as unknown as (RawListRow & { huge: number; titanic: number; gargantuan: number })[]) {
        row.category = deriveCategory(row.huge, row.titanic, row.gargantuan);
      }
      return rows;
    },
    'debug',
  );
}

export interface RawSimilarItemRow {
  name: string;
  slug: string | null;
  category: string | null;
  rap: number | null;
  exists: number | null;
}

export async function similarItemsFor(
  itemId: number,
  category: string | null,
  collectionName: string,
  excludeName: string,
): Promise<RawSimilarItemRow[]> {
  return log.timerFn(`similar items for ${itemId} (${category ?? 'collection'})`, async () => {
    const match = category
      ? sql`(CASE WHEN ${category} = 'Titanic' THEN i.titanic WHEN ${category} = 'Gargantuan' THEN i.gargantuan ELSE i.huge END) = 1`
      : sql`i.collection = ${collectionName}`;
    const rows = (await db.all<Omit<RawSimilarItemRow, 'category'> & { huge: number; titanic: number; gargantuan: number }>(sql`SELECT i.name, i.slug AS slug, i.huge, i.titanic, i.gargantuan,
             l_rap.value AS rap, l_exists.value AS "exists"
      FROM items i${LATEST_JOINS}
      WHERE i.id != ${itemId} AND LOWER(i.name) != LOWER(${excludeName}) AND ${match}
      ORDER BY CASE WHEN l_rap.value IS NULL THEN 1 ELSE 0 END, l_rap.value DESC, LOWER(i.name) ASC
      LIMIT 8`)) as unknown as RawSimilarItemRow[];
    for (const row of rows as unknown as (RawSimilarItemRow & { huge: number; titanic: number; gargantuan: number })[]) {
      row.category = deriveCategory(row.huge, row.titanic, row.gargantuan);
    }
    return rows;
  }, 'debug');
}

export async function itemByName(name: string): Promise<ItemRow | undefined> {
  return log.timerFn(`item by name ${name}`, async () => {
    return findItemByNameLower(name);
  }, 'debug');
}

// All rows sharing the base (collection, name), each with its own latest
// values. Includes tiered rows (tier surfaced so callers can separate the
// ladder from regular variants); chroma rows are included (colors resolved in
// rapService).
export async function variantsForItem(
  collectionName: string,
  name: string,
): Promise<RawVariantRow[]> {
  return log.timerFn(`variants for ${collectionName}/${name}`, async () => {
    return (await db.all<RawVariantRow>(sql`SELECT s.name AS name, s."displayName" AS displayName, s.slug AS slug,
             s.variant AS pt, s.shiny AS shiny, s.chroma AS chroma, s.tier AS tier,
             l_rap.value AS rap, l_exists.value AS "exists"
      FROM items s${LATEST_JOINS_SELF}
      WHERE s.collection = ${collectionName} AND LOWER(s.name) = LOWER(${name})
      ORDER BY s.tier ASC, pt ASC, shiny ASC, chroma ASC`)) as RawVariantRow[];
  }, 'debug');
}

export async function historyFor(
  itemId: number,
  metric: Metric = 'rap',
  limit = 200,
): Promise<{ captured_at: number; value: number }[]> {
  return log.timerFn(`history for ${itemId} ${metric}`, async () => {
    return loadHistory(itemId, metric, limit);
  }, 'debug');
}

export async function existsHistoryFor(
  itemId: number,
  limit = 200,
): Promise<{ captured_at: number; value: number }[]> {
  return log.timerFn(`exists history for ${itemId}`, async () => {
    return loadHistory(itemId, 'exists', limit);
  }, 'debug');
}

// True cross-variant total: sums the latest exists value of every sibling row
// sharing the base (collection, name). Reads from the pre-aggregated
// latest_snapshots table — no GROUP BY needed.
export async function totalLatestExists(itemId: number): Promise<number | null> {
  return log.timerFn(`total latest exists ${itemId}`, async () => {
    const rows = db
      .select({ total: sql<number | null>`SUM(${latestSnapshots.value})` })
      .from(latestSnapshots)
      .where(
        sql`${latestSnapshots.metric} = 'exists' AND ${latestSnapshots.itemId} IN (
          SELECT id FROM items
          WHERE collection = (SELECT collection FROM items WHERE id = ${itemId})
            AND name = (SELECT name FROM items WHERE id = ${itemId})
        )`,
      )
      .all() as { total: number | null }[];
    return rows[0]?.total ?? null;
  }, 'debug');
}
