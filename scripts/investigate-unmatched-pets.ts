// One-off investigation script. Mirrors the spec-driven report
// (scripts/old/05-spec-driven-items-rap-exists.ts) but focused on Pets
// feed entries. Read-only: never modifies the database.
//
// The matcher is the production buildEntryMatcher from
// src/services/sync/matching.ts, copied verbatim (per user request).
//
// Inputs:
//   .local/game/rap.json     — cached upstream RAP feed (BIG Games API)
//   .local/game/exists.json  — cached upstream exists feed
//   data/ps99.db             — current `items` + `category` tables
//
// Outputs:
//   .local/reports/feed-unmatched-pets.json — structured data
//   .local/reports/feed-unmatched-pets.html — pet-themed HTML report
//
// Run: npx tsx scripts/investigate-unmatched-pets.ts

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { createLogger } from '../src/logger.js';
import { config } from '../src/config.js';

// ============================================================================
// === matching.ts COPIED VERBATIM FROM src/services/sync/matching.ts =========
// ============================================================================
//
// User instruction: "take the existing matching.ts source as it currently
// exists and copy that implementation into the script. Do not import
// matching.ts; do not rewrite the matching logic independently."

const log = createLogger({ namespace: 'investigate', level: 'silent' }).child('matching');

interface MatchableItem {
  id: number;
  collectionName: string;
  name: string;
  displayName: string | null;
  description: string | null;
  colorVariants: string | null;
  configData: string | null;
  imageId: number | null;
  categoryName: string | null;
  hidden: boolean;
  huge: boolean;
  titanic: boolean;
  gargantuan: boolean;
}

type UnmatchedReason = 'no-candidate' | 'category-mismatch';

interface UnmatchedDetail {
  reason: UnmatchedReason;
  /** Collections the matcher considered before giving up. Empty for `no-candidate`. */
  ambiguousCandidates: string[];
  /** Whether the matcher attempted a `<id> <collectionToken>` suffixed lookup. */
  triedSuffixLookup: boolean;
}

interface MatchWarnings {
  unmatchedEntries: number;
  ambiguousNames: number;
  /**
   * Diagnostic for the most recent unmatched drop. Cleared on the next
   * successful match. Informational; not part of the warning counter
   * contract and not relied on by the public matcher API.
   */
  lastUnmatched?: UnmatchedDetail;
}

interface EntryMatcher {
  /** Returns the attributed base item, or null when nothing matches. */
  match(upstreamId: string, category?: string): MatchableItem | null;
  warnings(): MatchWarnings;
}

/** Observed catalog categories per collection (lowercased). */
type CategoryIndex = Map<string, ReadonlySet<string>>;

/** Alternate upstream ids per collection → item name → aliases. */
type AliasIndex = Map<string, Map<string, readonly string[]>>;

interface MatcherOptions {
  categories?: CategoryIndex;
  /**
   * ConfigName-derived alternate ids ("XPPotion | Titanic" → "Titanic",
   * "Flag Bundle" for the item named "Bundle O' Flags"). Feeds frequently use
   * these instead of the resolved display names.
   */
  aliases?: AliasIndex;
}

// Upstream skews between feed categories and catalog categories ("Charm" vs
// "Charms", "Lootbox" vs "Lootboxes"). Stemming plus a directional prefix
// check covers the observed pairs without a hand-maintained alias table.
function normalizeCategory(category: string): string {
  return category
    .toLowerCase()
    .replace(/ies$/, 'y')
    .replace(/(x|s|z|ch|sh)es$/, '$1')
    .replace(/s$/, '');
}

function categoriesMatch(feedCategory: string, observed: string): boolean {
  const feed = normalizeCategory(feedCategory);
  const other = normalizeCategory(observed);
  return feed.length > 0 && (feed === other || other.startsWith(feed));
}

// The RAP/exists feeds carry no collection field, so entries are matched by
// bare item name. Resolution stages for namespace collisions:
//   1. Category filter — pick the candidate whose collection's observed
//      categories match the feed entry's category ("Coins" as Charm vs
//      Enchant vs Potion).
//   2. Suffixed lookup — some catalogs name items "<Id> <Token>" while feeds
//      carry the bare id ("TNT" [Booth] → "TNT Booth" in Booths). When the
//      category identifies a collection, try that suffixed name there.
//   3. When a category is known but matches no candidate's domain (e.g.
//      exists-only "Currency" entries), the entry counts as unmatched rather
//      than being attributed arbitrarily. Pure alphabetical fallback applies
//      only when no category information exists at all.
function buildEntryMatcher(
  items: MatchableItem[],
  optionsOrCategories: MatcherOptions | CategoryIndex = {},
): EntryMatcher {
  // Accept a bare category index for the common single-index case.
  const options: MatcherOptions = optionsOrCategories instanceof Map
    ? { categories: optionsOrCategories }
    : optionsOrCategories;
  const categoriesByCollection = options.categories;
  const byName = new Map<string, MatchableItem[]>();
  for (const item of [...items].sort((a, b) => a.collectionName.localeCompare(b.collectionName))) {
    const list = byName.get(item.name) ?? [];
    list.push(item);
    byName.set(item.name, list);
  }

  // Alias index: feed ids that match no primary name ("Titanic",
  // "Enchant Bundle") resolve to their item through here.
  const byAlias = new Map<string, MatchableItem[]>();
  if (options.aliases) {
    for (const item of items) {
      const aliases = options.aliases.get(item.collectionName)?.get(item.name) ?? [];
      for (const alias of aliases) {
        const list = byAlias.get(alias) ?? [];
        if (!list.some((existing) => existing.id === item.id)) list.push(item);
        byAlias.set(alias, list);
      }
    }
  }

  // Primary-name matches take precedence, but alias matches are merged in so
  // the category stages can arbitrate ("Huge" the potion vs "Huge" the
  // XPPotion alias for "Huge XP Potion").
  function candidatesFor(upstreamId: string): MatchableItem[] {
    const primary = byName.get(upstreamId) ?? [];
    const aliased = byAlias.get(upstreamId) ?? [];
    if (aliased.length === 0) return primary;
    const merged = [...primary];
    for (const candidate of aliased) {
      if (!merged.some((existing) => existing.id === candidate.id)) merged.push(candidate);
    }
    return merged;
  }

  let unmatchedEntries = 0;
  let ambiguousNames = 0;
  let lastUnmatched: UnmatchedDetail | undefined;

  function attribute(upstreamId: string, candidates: MatchableItem[]): MatchableItem | null {
    const first = candidates[0];
    if (candidates.length > 1) {
      ambiguousNames += 1;
      log.warn(`name ${upstreamId} matches ${candidates.map((c) => c.collectionName).join('/')} attributing to ${first.collectionName}`)
    }
    return first;
  }

  // "Booths" → "Booth", "Hoverboards" → "Hoverboard".
  function collectionToken(collection: string): string {
    const stem = normalizeCategory(collection);
    return stem.charAt(0).toUpperCase() + stem.slice(1);
  }

  function suffixedLookup(
    upstreamId: string,
    category: string,
  ): MatchableItem | null {
    if (!categoriesByCollection) return null;
    for (const [collection, observed] of categoriesByCollection) {
      const coversCategory = [...observed].some((value) => categoriesMatch(category, value));
      if (!coversCategory) continue;
      const hit = byName.get(`${upstreamId} ${collectionToken(collection)}`);
      if (hit && hit.length > 0) {
        log.warn(`${upstreamId} [${category}] resolved via suffixed name ${hit[0].name} (${collection})`)
        return hit[0];
      }
    }
    return null;
  }

  function collectionObservedCovers(
    candidate: MatchableItem,
    category: string,
  ): boolean {
    const observed = categoriesByCollection?.get(candidate.collectionName);
    if (!observed) return true; // no signal — don't disqualify
    for (const value of observed) {
      if (categoriesMatch(category, value)) return true;
    }
    return false;
  }

  return {
    match(upstreamId: string, category?: string): MatchableItem | null {
      const candidates = candidatesFor(upstreamId);
      if (candidates.length === 0) {
        const suffixed = category !== undefined ? suffixedLookup(upstreamId, category) : null;
        if (suffixed) {
          lastUnmatched = undefined;
          return suffixed;
        }
        unmatchedEntries += 1;
        lastUnmatched = {
          reason: 'no-candidate',
          ambiguousCandidates: [],
          triedSuffixLookup: category !== undefined,
        };
        return null;
      }
      if (candidates.length === 1) {
        const [candidate] = candidates;
        // A single bare-name match whose collection doesn't cover the feed
        // category (e.g. the pet "Coin" vs feed "Coin" [Seed]) loses to a
        // category-matching suffixed name ("Coin Seed") when one exists.
        if (
          category !== undefined &&
          !collectionObservedCovers(candidate, category)
        ) {
          const suffixed = suffixedLookup(upstreamId, category);
          if (suffixed) {
            lastUnmatched = undefined;
            return suffixed;
          }
        }
        lastUnmatched = undefined;
        return candidate;
      }

      // Namespace collision across collections: prefer candidates whose
      // collection actually contains items of the feed entry's category.
      if (category && categoriesByCollection) {
        const resolved = candidates.filter((candidate) =>
          collectionObservedCovers(candidate, category),
        );
        if (resolved.length >= 1) {
          lastUnmatched = undefined;
          return attribute(upstreamId, resolved);
        }

        const suffixed = suffixedLookup(upstreamId, category);
        if (suffixed) {
          lastUnmatched = undefined;
          return suffixed;
        }

        // The category belongs to a domain none of the candidates cover:
        // honest unmatched instead of fabricated attribution.
        unmatchedEntries += 1;
        lastUnmatched = {
          reason: 'category-mismatch',
          ambiguousCandidates: candidates.map((c) => c.collectionName),
          triedSuffixLookup: true,
        };
        return null;
      }
      lastUnmatched = undefined;
      return attribute(upstreamId, candidates);
    },
    warnings: () => ({ unmatchedEntries, ambiguousNames, lastUnmatched }),
  };
}

// ============================================================================
// === end matching.ts verbatim copy =========================================
// ============================================================================

// ---------------------------------------------------------------------------
// Investigation config
// ---------------------------------------------------------------------------

// User instruction: "Ignore Catch, HPillar, Booth, Hoverboard, Fruit, Misc,
// Seed, EggFarm, Tower." These are the cross-collection categories whose
// feed entries the matcher correctly attributes to other collections (or
// counts as honest unmatched). They are filtered out of the "pets-related"
// gate entirely so the report focuses on feed entries that *look* like pets
// but where the matcher's behavior is worth investigating.
const SKIP_CATEGORIES = new Set(
  [
    'catch',
    'hpillar',
    'booth',
    'hoverboard',
    'fruit',
    'misc',
    'seed',
    'eggfarm',
    'tower',
  ].map((s) => s.toLowerCase()),
);

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const CACHE_DIR = './.local/game';
const OUT_DIR = './.local/reports';
const RAP_PATH = join(CACHE_DIR, 'rap.json');
const EXISTS_PATH = join(CACHE_DIR, 'exists.json');
const OUT_JSON = join(OUT_DIR, 'feed-unmatched-pets.json');
const OUT_HTML = join(OUT_DIR, 'feed-unmatched-pets.html');

// ---------------------------------------------------------------------------
// Feed entry shape (matches biggames.ts RapEntry)
// ---------------------------------------------------------------------------

interface RapEntry {
  category: string;
  value: number;
  configData: {
    id: string;
    pt?: number;
    sh?: number | boolean;
    cv?: number;
    tn?: number;
    vr?: unknown;
  };
}

// ---------------------------------------------------------------------------
// Classification result
// ---------------------------------------------------------------------------

interface UnmatchedDetailRow {
  id: string;
  category: string;
  value: number;
  pet_type: number | null;
  shiny: number | boolean | null;
  chroma: number | null;
  tier: number | null;
  reason: 'no-candidate' | 'category-mismatch' | 'unknown';
  ambiguousCandidates: string[];
  triedSuffixLookup: boolean;
}

interface MatchedRecord {
  id: string;
  category: string;
  attributedCollection: string;
  attributedName: string;
  attributedId: number;
  pet_type: number | null;
  shiny: number | boolean | null;
  chroma: number | null;
  tier: number | null;
}

interface Bucket {
  metric: 'rap' | 'exists';
  total: number;
  petsRelatedTotal: number;
  matchedPets: number;
  matchedOther: MatchedRecord[];
  unmatchedNoCandidate: UnmatchedDetailRow[];
  unmatchedCategoryMismatch: UnmatchedDetailRow[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isPetsRelated(
  category: string | undefined,
  id: string,
  petNames: Set<string>,
): boolean {
  // Drop cross-collection categories entirely (user instruction).
  if (category) {
    const stem = normalizeCategory(category);
    if (SKIP_CATEGORIES.has(stem)) return false;
    // Strict "Pet" category (Pets catalogs tag every entry "Uncategorized" —
    // so we also let the id match carry the day, mirroring the audit's
    // self-name seed for Pets).
    if (stem === 'pet' || stem.startsWith('pet ')) return true;
  }
  if (petNames.has(id)) return true;
  return false;
}

function dimsOf(e: RapEntry): {
  pet_type: number | null;
  shiny: number | boolean | null;
  chroma: number | null;
  tier: number | null;
} {
  return {
    pet_type: e.configData.pt ?? null,
    shiny: e.configData.sh ?? null,
    chroma: e.configData.cv ?? null,
    tier: e.configData.tn ?? null,
  };
}

function escapeHtml(s: unknown): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): void {
  if (!existsSync(RAP_PATH) || !existsSync(EXISTS_PATH)) {
    process.stderr.write(
      `[investigate] missing cache: run scripts/old/00-fetch-rap.ts and scripts/old/00-fetch-exists.ts first\n` +
        `  expected: ${RAP_PATH}\n` +
        `  expected: ${EXISTS_PATH}\n`,
    );
    process.exit(2);
  }
  const rapMtime = statSync(RAP_PATH).mtime.toISOString();
  const existsMtime = statSync(EXISTS_PATH).mtime.toISOString();

  const rapEntries: RapEntry[] = JSON.parse(readFileSync(RAP_PATH, 'utf8'));
  const existsEntries: RapEntry[] = JSON.parse(readFileSync(EXISTS_PATH, 'utf8'));

  // Read Pets items + category set from the database (read-only).
  const sqlite = new Database(config.dbPath, { readonly: true, fileMustExist: true });
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');

  const petsItems = sqlite
    .prepare(
      `SELECT i.id, i.collection AS collectionName, i.name, i.displayName,
              i.description, i.colorVariants, i.configData, i.imageId,
              i.categoryName, i.hidden, i.huge, i.titanic, i.gargantuan
         FROM items i WHERE i.collection = 'Pets'`,
    )
    .all() as MatchableItem[];

  const petsCategories = sqlite
    .prepare(
      `SELECT DISTINCT name FROM category
        WHERE name IN ('Pets', 'Pet', 'pet', 'pets')`,
    )
    .all() as Array<{ name: string }>;
  const petsCategorySet = new Set(
    petsCategories.map((r) => r.name.toLowerCase()).concat(['pets']),
  );

  const petItemsWithNoSnapshot = sqlite
    .prepare(
      `SELECT i.id, i.collection, i.name, i.displayName, i.categoryName,
                (SELECT value FROM snapshots WHERE item_id = i.id AND metric = 'rap'   ORDER BY captured_at DESC LIMIT 1) AS rap,
                (SELECT value FROM snapshots WHERE item_id = i.id AND metric = 'exists' ORDER BY captured_at DESC LIMIT 1) AS "exists"
           FROM items i
           WHERE i.collection = 'Pets'
             AND NOT EXISTS (SELECT 1 FROM snapshots s WHERE s.item_id = i.id)`,
    )
    .all() as Array<{
      id: number;
      collection: string;
      name: string;
      displayName: string | null;
      categoryName: string | null;
      rap: number | null;
      exists: number | null;
    }>;

  sqlite.close();

  // Build matcher with Pets-only inputs.
  const petsNames = new Set(petsItems.map((i) => i.name));
  const matcher = buildEntryMatcher(petsItems, {
    categories: new Map([['Pets', petsCategorySet]]),
    aliases: new Map(),
  });

  function classify(entries: RapEntry[], metric: 'rap' | 'exists'): Bucket {
    const total = entries.length;
    const petsRelated: RapEntry[] = [];
    const matchedPets: MatchedRecord[] = [];
    const matchedOther: MatchedRecord[] = [];
    const unmatchedNoCandidate: UnmatchedDetailRow[] = [];
    const unmatchedCategoryMismatch: UnmatchedDetailRow[] = [];

    for (const e of entries) {
      if (!isPetsRelated(e.category, e.configData.id, petsNames)) continue;
      petsRelated.push(e);

      const result = matcher.match(e.configData.id, e.category);
      const dims = dimsOf(e);
      if (result) {
        const rec: MatchedRecord = {
          id: e.configData.id,
          category: e.category,
          attributedCollection: result.collectionName,
          attributedName: result.name,
          attributedId: result.id,
          ...dims,
        };
        if (result.collectionName === 'Pets') matchedPets.push(rec);
        else matchedOther.push(rec);
      } else {
        const detail = matcher.warnings().lastUnmatched;
        const reason: UnmatchedDetailRow['reason'] =
          detail?.reason === 'no-candidate' || detail?.reason === 'category-mismatch'
            ? detail.reason
            : 'unknown';
        const row: UnmatchedDetailRow = {
          id: e.configData.id,
          category: e.category,
          value: e.value,
          ...dims,
          reason,
          ambiguousCandidates: detail?.ambiguousCandidates ?? [],
          triedSuffixLookup: detail?.triedSuffixLookup ?? false,
        };
        if (reason === 'no-candidate') unmatchedNoCandidate.push(row);
        else if (reason === 'category-mismatch') unmatchedCategoryMismatch.push(row);
        // 'unknown' falls through (not added to either bucket).
      }
    }

    return {
      metric,
      total,
      petsRelatedTotal: petsRelated.length,
      matchedPets: matchedPets.length,
      matchedOther,
      unmatchedNoCandidate,
      unmatchedCategoryMismatch,
    };
  }

  const rapResult = classify(rapEntries, 'rap');
  const existsResult = classify(existsEntries, 'exists');

  function bucketByCategory(
    recs: UnmatchedDetailRow[],
  ): Map<string, { count: number; examples: string[] }> {
    const m = new Map<string, { count: number; examples: string[] }>();
    for (const r of recs) {
      const cat = r.category || '(none)';
      const b = m.get(cat) ?? { count: 0, examples: [] };
      b.count += 1;
      if (b.examples.length < 3) b.examples.push(r.id);
      m.set(cat, b);
    }
    return m;
  }

  function bucketByAmbiguous(recs: UnmatchedDetailRow[]): Map<string, number> {
    const m = new Map<string, number>();
    for (const r of recs) {
      const key = r.ambiguousCandidates.slice().sort().join('/') || '(empty)';
      m.set(key, (m.get(key) ?? 0) + 1);
    }
    return m;
  }

  const rapNoCandByCat = bucketByCategory(rapResult.unmatchedNoCandidate);
  const rapNoCandByAmb = bucketByAmbiguous(rapResult.unmatchedNoCandidate);
  const rapCatMisByCat = bucketByCategory(rapResult.unmatchedCategoryMismatch);
  const rapCatMisByAmb = bucketByAmbiguous(rapResult.unmatchedCategoryMismatch);

  const exNoCandByCat = bucketByCategory(existsResult.unmatchedNoCandidate);
  const exNoCandByAmb = bucketByAmbiguous(existsResult.unmatchedNoCandidate);
  const exCatMisByCat = bucketByCategory(existsResult.unmatchedCategoryMismatch);
  const exCatMisByAmb = bucketByAmbiguous(existsResult.unmatchedCategoryMismatch);

  // ---- JSON output ----
  mkdirSync(OUT_DIR, { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(),
    inputs: {
      rapCache: { path: RAP_PATH, mtime: rapMtime },
      existsCache: { path: EXISTS_PATH, mtime: existsMtime },
      dbPath: config.dbPath,
    },
    skipCategories: Array.from(SKIP_CATEGORIES),
    totals: {
      rapEntries: rapResult.total,
      existsEntries: existsResult.total,
      rapPetsRelated: rapResult.petsRelatedTotal,
      existsPetsRelated: existsResult.petsRelatedTotal,
      rapMatchedPets: rapResult.matchedPets,
      existsMatchedPets: existsResult.matchedPets,
      rapMatchedOther: rapResult.matchedOther.length,
      existsMatchedOther: existsResult.matchedOther.length,
      rapUnmatched: rapResult.unmatchedNoCandidate.length + rapResult.unmatchedCategoryMismatch.length,
      existsUnmatched:
        existsResult.unmatchedNoCandidate.length + existsResult.unmatchedCategoryMismatch.length,
      petItemsWithNoSnapshot: petItemsWithNoSnapshot.length,
    },
    rap: {
      unmatchedNoCandidate: rapResult.unmatchedNoCandidate,
      unmatchedCategoryMismatch: rapResult.unmatchedCategoryMismatch,
      unmatchedNoCandidateByCategory: Object.fromEntries(rapNoCandByCat),
      unmatchedCategoryMismatchByCategory: Object.fromEntries(rapCatMisByCat),
      unmatchedNoCandidateByAmbiguous: Object.fromEntries(rapNoCandByAmb),
      unmatchedCategoryMismatchByAmbiguous: Object.fromEntries(rapCatMisByAmb),
      matchedOther: rapResult.matchedOther,
    },
    exists: {
      unmatchedNoCandidate: existsResult.unmatchedNoCandidate,
      unmatchedCategoryMismatch: existsResult.unmatchedCategoryMismatch,
      unmatchedNoCandidateByCategory: Object.fromEntries(exNoCandByCat),
      unmatchedCategoryMismatchByCategory: Object.fromEntries(exCatMisByCat),
      unmatchedNoCandidateByAmbiguous: Object.fromEntries(exNoCandByAmb),
      unmatchedCategoryMismatchByAmbiguous: Object.fromEntries(exCatMisByAmb),
      matchedOther: existsResult.matchedOther,
    },
    petItemsWithNoSnapshot,
  };
  writeFileSync(OUT_JSON, JSON.stringify(report, null, 2));

  // ---- HTML output ----
  // Render a single feed-dim value for display:
  //   numbers shown as numbers; null/0/empty string shown as "—";
  //   boolean true shown as ✓, false shown as —.
  const renderDim = (v: number | boolean | null | undefined): string => {
    if (v === null || v === undefined) return '—';
    if (typeof v === 'boolean') return v ? '✓' : '—';
    if (typeof v === 'number') return v.toString();
    return String(v);
  };

  const totals = report.totals;
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Pets Feed Unmatched — Investigation</title>
<style>
:root{
  --bg:#0b1020;
  --panel:#121831;
  --panel-2:#0f1530;
  --border:#26315c;
  --border-soft:#1c2547;
  --text:#e7ecff;
  --muted:#8b95b8;
  --accent:#ff7e6b;
  --accent-2:#ffd166;
  --good:#57e0a8;
  --warn:#ffae5a;
  --bad:#ff5d73;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.5}
a{color:var(--accent-2);text-decoration:none;border-bottom:1px dotted var(--accent-2)}
a:hover{color:var(--accent)}
.wrap{max-width:100%;padding:1.5rem 2rem 4rem}
header.hero{padding:1.5rem 0 0.5rem;border-bottom:1px solid var(--border);margin-bottom:1.5rem}
h1{font-size:1.6rem;letter-spacing:-.01em;margin:0 0 .25rem}
.subtitle{color:var(--muted);font-size:.9rem}
.meta{color:var(--muted);font-size:.78rem;margin-top:.75rem;line-height:1.6}
.meta code{background:rgba(255,255,255,.05);padding:.05rem .3rem;border-radius:3px;font-size:.85em}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:.75rem;margin:1.5rem 0}
.kpi{background:linear-gradient(180deg,var(--panel) 0%,var(--panel-2) 100%);border:1px solid var(--border);border-radius:10px;padding:.9rem 1rem;position:relative;overflow:hidden}
.kpi::before{content:"";position:absolute;inset:0 0 auto 0;height:3px;background:linear-gradient(90deg,var(--accent),var(--accent-2))}
.kpi b{display:block;font-size:1.6rem;font-weight:600;letter-spacing:-.01em;margin-top:.15rem;font-variant-numeric:tabular-nums}
.kpi span{color:var(--muted);font-size:.76rem;text-transform:uppercase;letter-spacing:.05em}
.kpi.bad b{color:var(--bad)}
.kpi.warn b{color:var(--warn)}
.kpi.good b{color:var(--good)}
.kpi.dim b{color:var(--muted);opacity:.6}
section{margin:2.5rem 0 0}
h2{font-size:1.15rem;margin:0 0 .75rem;letter-spacing:-.005em;display:flex;align-items:center;gap:.5rem}
h2 .count{color:var(--muted);font-weight:400;font-size:.85em;margin-left:.25rem}
h3{font-size:1rem;margin:1.5rem 0 .5rem;color:var(--muted);font-weight:600;letter-spacing:.03em;text-transform:uppercase}
h3 .count{color:var(--muted);font-weight:400;text-transform:none;font-size:.85em;margin-left:.25rem}

/* Tables: sticky header, scrollable container, grouped rows for same-id spans. */
.tbl{width:100%;border-collapse:collapse;background:var(--panel);font-size:.9rem;font-variant-numeric:tabular-nums}
.tbl th,.tbl td{padding:.6rem .9rem;text-align:left;border-bottom:1px solid var(--border-soft);vertical-align:top}
.tbl th{background:var(--panel-2);color:var(--muted);font-weight:600;text-transform:uppercase;letter-spacing:.05em;font-size:.74rem;position:sticky;top:0;z-index:1;border-bottom:1px solid var(--border)}
.tbl tbody tr:hover{background:rgba(255,255,255,.025)}
.tbl .num{text-align:right;white-space:nowrap}
.tbl .cat{color:var(--accent-2);font-weight:600;white-space:nowrap}
.tbl .center{text-align:center;white-space:nowrap}
.tbl .id{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.85rem}
.tbl .val{font-variant-numeric:tabular-nums}
.tbl .dim{text-align:center;white-space:nowrap;min-width:4.5em}
.tbl .reason{display:inline-block;padding:.12rem .42rem;border-radius:4px;font-size:.7rem;font-weight:600;letter-spacing:.05em;text-transform:uppercase;font-family:ui-monospace,Menlo,Consolas,monospace}
.tbl .reason.nc{background:rgba(255,93,115,.18);color:#ffb8be}
.tbl .reason.cm{background:rgba(255,174,90,.18);color:#ffd29a}
.tbl .reason.uk{background:rgba(139,149,184,.22);color:#d0d6e8}
.tbl .var-list{display:flex;flex-direction:column;gap:.1rem}
.tbl .var{color:var(--muted);font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.82rem;line-height:1.4}
.tbl .var .key{color:var(--accent-2);font-weight:600}
.tbl .var .v{color:var(--text);font-weight:400}
.tbl .id-row td{background:rgba(255,126,107,.06);border-top:2px solid var(--accent)}
.tbl .id-row:hover td{background:rgba(255,126,107,.10)}
.tbl-wrap{position:relative;max-height:600px;overflow:auto;border-radius:10px;border:1px solid var(--border);background:var(--panel);margin-bottom:.5rem}
.tbl-wrap::after{content:"";position:absolute;left:0;right:0;bottom:0;height:36px;background:linear-gradient(180deg,transparent,var(--panel));pointer-events:none;border-bottom-left-radius:10px;border-bottom-right-radius:10px}
.tbl-wrap .tbl{border:0;border-radius:0}
.tbl-wrap-empty{color:var(--muted);font-style:italic;padding:1rem;border:1px dashed var(--border-soft);border-radius:10px;text-align:center;margin-bottom:1rem}

/* Layout */
.callout{background:linear-gradient(180deg,var(--panel) 0%,var(--panel-2) 100%);border:1px solid var(--border);border-radius:10px;padding:1rem 1.2rem;margin:0 0 1.5rem}
.callout h3{margin:0 0 .35rem;font-size:.9rem;text-transform:none;letter-spacing:0;color:var(--accent-2);font-weight:600}
.callout p{margin:.25rem 0;color:var(--muted);font-size:.85rem}
.callout ul{margin:.25rem 0 .25rem 1.25rem;color:var(--muted);font-size:.85rem;padding:0}
.callout code{background:rgba(255,255,255,.05);padding:.05rem .3rem;border-radius:3px}
.legend{display:flex;flex-wrap:wrap;gap:.5rem;margin-bottom:.75rem;align-items:center}
.legend .lbl{color:var(--muted);font-size:.75rem;text-transform:uppercase;letter-spacing:.05em;margin-right:.25rem}
.legend .pill{font-size:.72rem;padding:.15rem .5rem;border:1px solid var(--border);border-radius:999px;background:var(--panel);color:var(--muted);font-family:ui-monospace,Menlo,Consolas,monospace}
.empty{color:var(--muted);font-style:italic;padding:.5rem 0;text-align:center}
.row-2col{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:1rem;align-items:start}
.row-2col > div{min-width:0}
</style>
</head>
<body>
<div class="wrap">

<header class="hero">
<h1>Pets Feed Entries — Unmatched Investigation</h1>
<div class="subtitle">Mirrors <code>scripts/old/05-spec-driven-items-rap-exists.ts</code> for Pets. Read-only.</div>
<div class="meta">
Generated <code>${escapeHtml(report.generatedAt)}</code>.<br>
Cache: <code>rap.json</code>@<code>${escapeHtml(rapMtime)}</code>, <code>exists.json</code>@<code>${escapeHtml(existsMtime)}</code>.<br>
DB: <code>${escapeHtml(config.dbPath)}</code>.<br>
Skipped feed categories: ${Array.from(SKIP_CATEGORIES).map(escapeHtml).join(', ')}.
</div>
</header>

<section>
<div class="kpis">
<div class="kpi"><span>Total rap entries</span><b>${totals.rapEntries.toLocaleString()}</b></div>
<div class="kpi"><span>Total exists entries</span><b>${totals.existsEntries.toLocaleString()}</b></div>
<div class="kpi"><span>Pets-related rap</span><b>${totals.rapPetsRelated.toLocaleString()}</b></div>
<div class="kpi"><span>Pets-related exists</span><b>${totals.existsPetsRelated.toLocaleString()}</b></div>
<div class="kpi good"><span>rap matched to Pets</span><b>${totals.rapMatchedPets.toLocaleString()}</b></div>
<div class="kpi good"><span>exists matched to Pets</span><b>${totals.existsMatchedPets.toLocaleString()}</b></div>
<div class="kpi warn"><span>rap matched to other</span><b>${totals.rapMatchedOther.toLocaleString()}</b></div>
<div class="kpi warn"><span>exists matched to other</span><b>${totals.existsMatchedOther.toLocaleString()}</b></div>
<div class="kpi bad"><span>rap unmatched</span><b>${totals.rapUnmatched.toLocaleString()}</b></div>
<div class="kpi bad"><span>exists unmatched</span><b>${totals.existsUnmatched.toLocaleString()}</b></div>
<div class="kpi"><span>Pets items w/ no snapshot</span><b>${totals.petItemsWithNoSnapshot.toLocaleString()}</b></div>
</div>
</section>

<section>
<h2>Why these are unmatched</h2>
<div class="callout">
<p>The matcher correctly cannot attribute these to Pets for one of two reasons:</p>
<ul>
<li><b style="color:var(--bad)">no-candidate</b> — the feed id has no Pets base row in <code>items</code>. Either a new seasonal pet (Valentines, Astral, Mr Krabs, Pinata, Cowboy, Frost Dragon, etc.) that BIG has added to the feed but hasn't put in the catalog yet, or a known rotated pet (Anubis, BIG Maskot, Bladee, Titanic Toilet Cat, Chroma Balloon family) that exists in the feed but is no longer in the catalog.</li>
<li><b style="color:var(--warn)">category-mismatch</b> — the matcher finds Pets candidates but the feed <code>category</code> doesn't match Pets' observed category set. Cross-collection collisions (pet feed entries whose feed category puts them in another collection's domain) and cross-cutting event categories that the matcher correctly excludes from Pets.</li>
</ul>
</div>
</section>

<section>
<h2>RAP Unmatched <span class="count">(${rapResult.unmatchedNoCandidate.length + rapResult.unmatchedCategoryMismatch.length})</span></h2>
<div class="row-2col">
<div>
<h3>no-candidate <span class="count">(${rapResult.unmatchedNoCandidate.length})</span></h3>
${fullUnmatchedTable(rapResult.unmatchedNoCandidate, 'no-candidate')}
</div>
<div>
${fullUnmatchedTable(rapResult.unmatchedCategoryMismatch, 'category-mismatch')}
<h3>category-mismatch <span class="count">(${rapResult.unmatchedCategoryMismatch.length})</span></h3>
</div>
</div>
<h3>by feed category (no-candidate)</h3>
${tableFromCategoryMap(rapNoCandByCat)}
<h3>by feed category (category-mismatch)</h3>
${tableFromCategoryMap(rapCatMisByCat)}
</section>

<section>
<h2>Exists Unmatched <span class="count">(${existsResult.unmatchedNoCandidate.length + existsResult.unmatchedCategoryMismatch.length})</span></h2>
<div class="row-2col">
<div>
<h3>no-candidate <span class="count">(${existsResult.unmatchedNoCandidate.length})</span></h3>
${fullUnmatchedTable(existsResult.unmatchedNoCandidate, 'no-candidate')}
</div>
<div>
${fullUnmatchedTable(existsResult.unmatchedCategoryMismatch, 'category-mismatch')}
<h3>category-mismatch <span class="count">(${existsResult.unmatchedCategoryMismatch.length})</span></h3>
</div>
</div>
<h3>by feed category (no-candidate)</h3>
${tableFromCategoryMap(exNoCandByCat)}
<h3>by feed category (category-mismatch)</h3>
${tableFromCategoryMap(exCatMisByCat)}
</section>

${matchedOtherSection('rap', rapResult.matchedOther, totals.rapMatchedOther)}
${matchedOtherSection('exists', existsResult.matchedOther, totals.existsMatchedOther)}

<section>
<h2>Pets items with no snapshot <span class="count">(${totals.petItemsWithNoSnapshot})</span></h2>
<p class="meta">Catalog has these Pets items but the feed has never reported a value, or the matcher can't find them. Candidates for rotated-pet handling or hidden curation.</p>
${petItemsNoSnapshotTable(petItemsWithNoSnapshot)}
</section>

</div>
</body>
</html>`;

  function matchedOtherSection(
    metric: 'rap' | 'exists',
    recs: MatchedRecord[],
    total: number,
  ): string {
    if (total === 0) return '';
    const label = metric === 'rap' ? 'rap' : 'exists';
    return `
<section>
<h2>${label} matched to a non-Pets collection <span class="count">(${total})</span></h2>
${matchedOtherTable(recs)}
</section>`;
  }

  function fullUnmatchedTable(
    recs: UnmatchedDetailRow[],
    reasonLabel: 'no-candidate' | 'category-mismatch',
  ): string {
    if (recs.length === 0) {
      return '<div class="tbl-wrap-empty">No entries in this bucket.</div>';
    }
    const sorted = [...recs].sort((a, b) => a.id.localeCompare(b.id));
    // Group consecutive same-id rows under a single header row.
    const reasonClass = reasonLabel === 'no-candidate' ? 'nc' : 'cm';
    const ambiguousCol = reasonLabel === 'category-mismatch';

    const head = `<tr>
<th class="center" style="width:3em">#</th>
<th>id</th>
<th>feed category</th>
<th class="num">value</th>
<th class="center">pet type</th>
<th class="center">shiny</th>
<th class="center">chroma</th>
<th class="center">tier</th>
<th>variants (${sorted.length})</th>
${ambiguousCol ? '<th>ambiguous candidates</th><th class="center">suffixed</th>' : ''}
</tr>`;

    // Walk sorted and group by id; emit id-row + variant list per group.
    const body: string[] = [];
    let i = 0;
    let groupIndex = 0;
    while (i < sorted.length) {
      const group: UnmatchedDetailRow[] = [];
      const id = sorted[i].id;
      while (i < sorted.length && sorted[i].id === id) {
        group.push(sorted[i]);
        i += 1;
      }
      groupIndex += 1;
      const head_row = group[0];
      const variantsHtml =
        '<div class="var-list">' +
        group
          .map(
            (r) =>
              `<span class="var"><span class="key">pt=${renderDim(r.pet_type)}</span> <span class="key">sh=${renderDim(r.shiny)}</span> <span class="key">cv=${renderDim(r.chroma)}</span> <span class="key">tn=${renderDim(r.tier)}</span> <span class="key">v=</span><span class="v">${r.value.toLocaleString()}</span></span>`,
          )
          .join('') +
        '</div>';
      const cells = [
        `<td class="num">${groupIndex}</td>`,
        `<td class="id" title="${escapeHtml(head_row.id)}">${escapeHtml(head_row.id)}</td>`,
        `<td class="cat">${escapeHtml(head_row.category)}</td>`,
        `<td class="num val"><b>${head_row.value.toLocaleString()}</b></td>`,
        `<td class="center">${renderDim(head_row.pet_type)}</td>`,
        `<td class="center">${renderDim(head_row.shiny)}</td>`,
        `<td class="center">${renderDim(head_row.chroma)}</td>`,
        `<td class="center">${renderDim(head_row.tier)}</td>`,
        `<td>${variantsHtml} <span class="reason ${reasonClass}" style="margin-left:.4em">${head_row.reason}</span></td>`,
      ];
      if (ambiguousCol) {
        cells.push(
          `<td>${head_row.ambiguousCandidates.length ? head_row.ambiguousCandidates.map(escapeHtml).join(', ') : '—'}</td>`,
        );
        cells.push(`<td class="center">${head_row.triedSuffixLookup ? 'yes' : 'no'}</td>`);
      }
      body.push(`<tr class="id-row">${cells.join('')}</tr>`);
    }

    return `<div class="tbl-wrap"><table class="tbl"><thead>${head}</thead><tbody>${body.join('')}</tbody></table></div>`;
  }

  function tableFromCategoryMap(
    m: Map<string, { count: number; examples?: string[] }>,
  ): string {
    if (m.size === 0) {
      return '<div class="tbl-wrap-empty">No entries in this bucket.</div>';
    }
    const rows = [...m.entries()].sort((a, b) => b[1].count - a[1].count);
    const head = '<tr><th>Feed category</th><th class="num">Count</th><th>Examples</th></tr>';
    const body = rows
      .map(
        ([k, v]) =>
          `<tr><td class="cat">${escapeHtml(k)}</td><td class="num">${v.count.toLocaleString()}</td><td>${(v.examples ?? []).map(escapeHtml).join(', ')}</td></tr>`,
      )
      .join('\n');
    return `<div class="tbl-wrap"><table class="tbl"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
  }

  function matchedOtherTable(recs: MatchedRecord[]): string {
    if (recs.length === 0) {
      return '<div class="tbl-wrap-empty">No entries in this bucket.</div>';
    }
    const sorted = [...recs].sort((a, b) => a.id.localeCompare(b.id));
    // Group consecutive same-id rows.
    const head = '<tr><th>id</th><th>feed category</th><th>attributed to</th><th>attributed name</th><th class="center">pet type</th><th class="center">shiny</th><th class="center">chroma</th><th class="center">tier</th><th class="num">id</th></tr>';
    const body: string[] = [];
    let i = 0;
    while (i < sorted.length) {
      const id = sorted[i].id;
      const group: MatchedRecord[] = [];
      while (i < sorted.length && sorted[i].id === id) {
        group.push(sorted[i]);
        i += 1;
      }
      const head_row = group[0];
      const variantsHtml =
        '<div class="var-list">' +
        group
          .map(
            (r) =>
              `<span class="var"><span class="key">pt=${renderDim(r.pet_type)}</span> <span class="key">sh=${renderDim(r.shiny)}</span> <span class="key">cv=${renderDim(r.chroma)}</span> <span class="key">tn=${renderDim(r.tier)}</span></span>`,
          )
          .join('') +
        '</div>';
      body.push(
        `<tr class="id-row">` +
          `<td class="id" title="${escapeHtml(head_row.id)}">${escapeHtml(head_row.id)}</td>` +
          `<td class="cat">${escapeHtml(head_row.category)}</td>` +
          `<td>${escapeHtml(head_row.attributedCollection)}</td>` +
          `<td>${escapeHtml(head_row.attributedName)}</td>` +
          `<td class="center">${renderDim(head_row.pet_type)}</td>` +
          `<td class="center">${renderDim(head_row.shiny)}</td>` +
          `<td class="center">${renderDim(head_row.chroma)}</td>` +
          `<td class="center">${renderDim(head_row.tier)}</td>` +
          `<td class="num">${head_row.attributedId}</td>` +
          `</tr>`,
      );
      body.push(
        `<tr>` +
          `<td></td><td></td><td></td><td></td>` +
          `<td colspan="4">${variantsHtml}</td>` +
          `<td class="num">× ${group.length}</td>` +
          `</tr>`,
      );
    }
    return `<div class="tbl-wrap"><table class="tbl"><thead>${head}</thead><tbody>${body.join('')}</tbody></table></div>`;
  }

  function petItemsNoSnapshotTable(
    items: { id: number; collection: string; name: string; displayName: string | null; categoryName: string | null; rap: number | null; exists: number | null }[],
  ): string {
    if (items.length === 0) {
      return '<div class="tbl-wrap-empty">All Pets items have at least one snapshot.</div>';
    }
    const rows = items
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(
        (i) =>
          `<tr><td>${escapeHtml(i.name)}</td><td>${escapeHtml(i.displayName ?? '—')}</td><td>${escapeHtml(i.categoryName ?? '—')}</td><td class="num val">${i.rap === null ? '—' : i.rap.toLocaleString()}</td><td class="num val">${i.exists === null ? '—' : i.exists.toLocaleString()}</td><td class="num">${i.id}</td></tr>`,
      )
      .join('\n');
    const head = '<tr><th>name</th><th>displayName</th><th>categoryName</th><th class="num">rap</th><th class="num">exists</th><th class="num">id</th></tr>';
    return `<div class="tbl-wrap"><table class="tbl"><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
  }

  writeFileSync(OUT_HTML, html);

  // ---- console summary ----
  process.stdout.write(
    [
      `[investigate] rap cache mtime: ${rapMtime}`,
      `[investigate] exists cache mtime: ${existsMtime}`,
      `[investigate] db: ${config.dbPath}`,
      `[investigate] skip categories: ${Array.from(SKIP_CATEGORIES).join(', ')}`,
      `[investigate] rap feed: ${rapResult.total}, pets-related: ${rapResult.petsRelatedTotal}, matched-pets: ${rapResult.matchedPets}, matched-other: ${rapResult.matchedOther.length}, unmatched: ${rapResult.unmatchedNoCandidate.length + rapResult.unmatchedCategoryMismatch.length} (no-cand: ${rapResult.unmatchedNoCandidate.length}, cat-mis: ${rapResult.unmatchedCategoryMismatch.length})`,
      `[investigate] exists feed: ${existsResult.total}, pets-related: ${existsResult.petsRelatedTotal}, matched-pets: ${existsResult.matchedPets}, matched-other: ${existsResult.matchedOther.length}, unmatched: ${existsResult.unmatchedNoCandidate.length + existsResult.unmatchedCategoryMismatch.length} (no-cand: ${existsResult.unmatchedNoCandidate.length}, cat-mis: ${existsResult.unmatchedCategoryMismatch.length})`,
      `[investigate] pets items w/ no snapshot: ${petItemsWithNoSnapshot.length}`,
      `[investigate] json -> ${OUT_JSON}`,
      `[investigate] html -> ${OUT_HTML}`,
    ].join('\n') + '\n',
  );
}

main();
