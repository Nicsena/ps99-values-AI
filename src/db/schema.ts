import { sql } from 'drizzle-orm';
import { sqliteTable, text, integer, uniqueIndex, index, primaryKey } from 'drizzle-orm/sqlite-core';

export const collections = sqliteTable('collections', {
  name: text('name').primaryKey(),
  /** Singular human-readable form ("Pets" → "Pet", "MiscItems" → "Misc"). */
  displayName: text('displayName'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  /** Reserved for curation: hidden collections stay synced but could be
   * excluded from listings. Currently unused — no collection is flagged. */
  hidden: integer('hidden', { mode: 'boolean' }).notNull().default(false),
  dateSynced: integer('date_synced', { mode: 'timestamp' }),
});

// Upstream item categories (one row per singular collection category).
export const category = sqliteTable('category', {
  name: text('name').primaryKey(),
  hidden: integer('hidden', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('createdAt', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
});

// One row per variant of an upstream item. Variant dimensions live directly on
// the row so every addressable variant has its own identity and slug.
export const items = sqliteTable(
  'items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    collectionName: text('collection')
      .notNull()
      .references(() => collections.name),
    name: text('name').notNull(),
    displayName: text('displayName'),
    description: text('description'),
    // Canonical slug, stored lowercase at write time so lookups can use exact
    // indexed matches instead of LOWER() scans. Nullable: chroma/tier-only
    // variants are not URL-addressable yet (slugs deferred).
    slug: text('slug'),
    // JSON array [{id, name, chance}] from upstream animations.colorVariants;
    // maps chroma levels (cv) to color names. NULL for non-chroma items.
    colorVariants: text('colorVariants'),
    // Raw upstream configData JSON, captured at catalog sync time.
    configData: text('configData'),
    // Upstream internal category string (e.g. "Exclusive Eggs", "Update 5");
    // joins loosely to category.name where hidden flags drive visibility.
    categoryName: text('categoryName'),
    hidden: integer('hidden', { mode: 'boolean' }).notNull().default(false),
    imageId: integer('imageId'),
    huge: integer('huge', { mode: 'boolean' }).notNull().default(false),
    titanic: integer('titanic', { mode: 'boolean' }).notNull().default(false),
    gargantuan: integer('gargantuan', { mode: 'boolean' }).notNull().default(false),
    // Variant dimensions (upstream pt / sh / cv / tn). tier uses a 0 sentinel
    // instead of NULL because SQLite treats NULLs as distinct in unique indexes.
    variant: integer('variant').notNull().default(0),
    shiny: integer('shiny', { mode: 'boolean' }).notNull().default(false),
    chroma: integer('chroma').notNull().default(0),
    tier: integer('tier').notNull().default(0),
    createdAt: integer('createdAt', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    uniqueIndex('items_identity_uq').on(
      t.collectionName,
      t.name,
      t.variant,
      t.shiny,
      t.chroma,
      t.tier,
    ),
    uniqueIndex('items_slug_uq').on(t.slug),
  ],
);

// Merged market snapshots for both metrics, keyed directly to items rows. The
// unique index makes duplicate (item, metric, timestamp) rows structurally
// impossible. The (metric, item_id, captured_at DESC) composite index lets the
// listings window function (ROW_NUMBER ... ORDER BY captured_at DESC) and the
// per-item history ORDER BY captured_at DESC queries use the index directly
// without a temp B-tree over all rows.
export const snapshots = sqliteTable(
  'snapshots',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    itemId: integer('item_id')
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    metric: text('metric', { enum: ['rap', 'exists'] }).notNull(),
    value: integer('value').notNull(),
    capturedAt: integer('captured_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [
    uniqueIndex('snapshots_unique_idx').on(t.itemId, t.metric, t.capturedAt),
    index('snapshots_metric_item_captured_at_desc_idx').on(
      t.metric,
      t.itemId,
      sql`${t.capturedAt} DESC`,
    ),
  ],
);

// Pre-aggregated "latest value" per (item, metric). Reads from listings,
// item detail, and similar-items queries become PK joins instead of
// GROUP BY + MAX + self-join aggregations against snapshots. ~14k rows.
// Updated in the same runFeed transaction as snapshots inserts.
export const latestSnapshots = sqliteTable(
  'latest_snapshots',
  {
    itemId: integer('item_id')
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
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
    itemId: integer('item_id')
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    metric: text('metric', { enum: ['rap', 'exists'] }).notNull(),
    value: integer('value').notNull(),
    capturedAt: integer('captured_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.itemId, t.metric] })],
);

export const appSettings = sqliteTable('app_settings', {
  name: text('name').primaryKey(),
  value: text('value').notNull(),
  type: text('type').notNull().$type<'string' | 'number' | 'boolean' | 'json'>(),
  protected: integer('protected', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdateFn(() => new Date()),
});

export type Collection = typeof collections.$inferSelect;
export type NewCollection = typeof collections.$inferInsert;
export type Category = typeof category.$inferSelect;
export type NewCategory = typeof category.$inferInsert;
export type Item = typeof items.$inferSelect;
export type NewItem = typeof items.$inferInsert;
export type Snapshot = typeof snapshots.$inferSelect;
export type NewSnapshot = typeof snapshots.$inferInsert;
export type LatestSnapshot = typeof latestSnapshots.$inferSelect;
export type NewLatestSnapshot = typeof latestSnapshots.$inferInsert;
export type LatestOldSnapshot = typeof latestOldSnapshots.$inferSelect;
export type NewLatestOldSnapshot = typeof latestOldSnapshots.$inferInsert;
export type AppSetting = typeof appSettings.$inferSelect;
export type NewAppSetting = typeof appSettings.$inferInsert;
