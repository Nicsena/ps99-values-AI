# PS99Values — Current State

As of 2026-09-06.

## What works
- Cron-driven sync pipeline (`src/services/sync/`). Items and snapshots written to SQLite via Drizzle (`src/db/`).
- HTTP server: Express 5 + EJS (`src/index.ts`, `src/app.ts`, `views/`). Endpoints:
  - Pages: `/`, `/items`, `/items/:slug`, `/healthz`
  - API: `/api/items`, `/api/search`, `/api/refresh`
- Variant storage: every variant dim (pet_type, shiny, chroma, tier) is in the `items` identity tuple. See `src/db/schema.ts`.
- Pre-aggregated `latest_snapshots` and `latest_old_snapshots` tables (`migration 0008`) make listings and item-detail queries fast at any scale.
- Redis cache via `src/cache/index.ts`. `CACHE_DISABLED=1` disables it.
- Frontend: EJS templates, plain browser JS at `public/js/`, no build step. CDN scripts (lucide, chart.js) pinned with SRI.
- One-off scripts at `scripts/`: `reseed.ts`, `sri.ts`, `apply-snapshots-index.ts`, `prune-snapshots.ts`, `investigate-unmatched-pets.ts`, `serve-reports.ts`.
- Tests: 13 files, 187 tests, all passing. `npm run typecheck && npm run lint && npm test` all green.

## Currently investigating
- Pets feed unmatched: 169 unmatched RAP / 215 unmatched exists. See `ai/reports/feed-unmatched-pets-investigation.md`.

## Known API quirks
For the full list, see `ai/plans/big-games-api-quirks-and-solutions.md`. Top 8:

1. **Feed ids ≠ display names.** Fix: configName-stripped alias index.
2. **Punctuation drift** between feeds and catalogs. Fix: alias index.
3. **Charms/Potions/Enchants have no name keys.** Fix: configName prefix.
4. **Cross-collection name collisions** (Coins, Cats, Dragons, Axolotls). Fix: category filter on the matcher.
5. **Feed `category` is singular**, collection names are plural. Fix: stemming + directional prefix.
6. **Pets tag everything "Uncategorized".** Fix: seed the collection's own name.
7. **`tn=1` means base item** (not a separate tier). Fix: collapse onto the base row in ingest.
8. **Placeholder icon `13824100032`.** Fix: blacklist in `PLACEHOLDER_ASSET_IDS`.

## Important architecture
- **Pipeline**: `src/services/sync/{runner,ingest,catalog,matching,retry,index}.ts`. The matcher (`src/services/sync/matching.ts`) is pure — no I/O — so it can be unit-tested in isolation.
- **Variant identity**: `(collection, name, variant, shiny, chroma, tier)` is the unique tuple on `items`. See `src/db/schema.ts`.
- **Snapshots**: merged table `snapshots` with `UNIQUE(itemId, metric, capturedAt)`. Indexed.
- **Frontend**: EJS templates in `views/`, plain browser JS in `public/js/`, no build. CDN scripts pinned with SRI in `views/partials/header.ejs`.
- **Config**: env-driven via Zod (`src/config.ts`). Validated and frozen at startup.
- **Cache**: Redis via `src/cache/index.ts`. TTLs: listings 900s, item detail 3600s, home 300s. Disabled with `CACHE_DISABLED=1`.

## Things NOT to change
- The variant storage model: every dim in the identity tuple. Do not add a "variants" table.
- `lastUnmatched` in the matcher is informational only; it is not part of the public matcher API contract.
- The primary-dim filter in `getBaseItemsWithCollection` (`variant=0, shiny=0, chroma=0, tier=0`) does not mean "no variants" — it means "the base row only."
- `SPECS` in `src/services/collectionSpecs.ts` is read at matcher build time, not via a hot-path DB lookup.
- New top-level `.ts` files outside `scripts/` and `src/` are not the convention.
- The debug logging level on the running instance is intentional — do not change it.

## Last known issue

DB performance — resolved. The listings CTE was replaced by direct PK joins against `latest_snapshots` (migration `0008`); the running instance's 1.9M snapshots are bounded by `snapshots_metric_item_captured_at_desc_idx` (migration `0007`). Cold-cache listings query: 25–28s → <200ms; per-item history: 4.4s → <1ms. Full diagnostic + per-fix contribution: `ai/plans/database-query-performance.md` §17.

## Next things to investigate
1. **Halloween/event Pets items with no snapshot** — handle via `HIDDEN_ITEMS` or a "rotated pet" config in `src/services/collectionSpecs.ts`.
2. **Option C from the Pets unmatched report** — loosen cat-mis filter for cross-cutting categories (Catch, HPillar, EggFarm, Tower).
3. **Narrow cache invalidation** — replace the per-sync `cacheFlush()` in `runner.ts` with `cacheInvalidateListings()` (lists + item detail + home only) gated by a data-change check. The dev server still calls full `cacheFlush()` on every sync. See `ai/plans/database-query-performance.md` §16 risk #4.
