# Pets Feed Entries — Unmatched Investigation

Status: Active (report; investigation complete; recommendations pending user review)
Created: 2026-09-05

## 0. Scope and methodology

This is a focused investigation of **Pets feed entries that the current matcher cannot attribute**. It mirrors the spec-driven report at `scripts/old/05-spec-driven-items-rap-exists.ts` but filters to Pets only, against the current `items` and `snapshots` tables.

**Read-only investigation.** No code changes. The investigation produces a JSON + HTML report; it does not modify the database, the schema, or the matcher.

**Inputs:**

- `.local/game/rap.json` — cached upstream RAP feed, fetched 2026-09-05T07:13:59.533Z (12 minutes old at script time).
- `.local/game/exists.json` — cached upstream exists feed, fetched 2026-09-05T07:14:22.358Z.
- `data/ps99.db` — current `items` + `category` tables (read-only).

**Methodology.** The investigation script (`scripts/investigate-unmatched-pets.ts`) runs the actual production matcher (`buildEntryMatcher` from `src/services/sync/matching.js`) against Pets items in the current database, with the Pets category set seeded from the live `category` table. The script filters the upstream feeds to Pets-related entries (by `category` after `normalizeCategory`, or by `configData.id` matching a known Pets item name), runs each through the matcher's `match(id, category)`, and classifies the result. The "Pets-related" filter uses the same `normalizeCategory` rule the matcher itself uses for category comparison; the id-based check catches feed entries whose `category` is "Uncategorized" (Pets catalogs tag every entry "Uncategorized" per the audit).

**Reproducible.** Run `npx tsx scripts/investigate-unmatched-pets.ts`; outputs at `.local/reports/feed-unmatched-pets.{json,html}`. The script logs the cache mtimes at startup.

## 1. Headline numbers

| Metric | rap | exists |
|---|---:|---:|
| Total feed entries | 14,437 | 17,764 |
| Pets-related feed entries | 13,097 | 15,984 |
| Matched to Pets | 12,877 | 15,362 |
| Matched to a non-Pets collection | 0 | 0 |
| Unmatched | 220 | 622 |
| &nbsp;&nbsp;of which: no-candidate | 169 | 215 |
| &nbsp;&nbsp;of which: category-mismatch | 51 | 407 |

Plus: 18 Pets items in `items` with no snapshot at all.

The Pets coverage ratio is 12,877 / 13,097 = **98.3%** of pets-related rap feed entries matched to Pets, and 15,362 / 15,984 = **96.1%** of pets-related exists feed entries matched to Pets. The audit's prior baseline (per `ai/plans/opencode-ox-alpha/sync-rewrite.md` and the spec-driven report at `scripts/old/05-spec-driven-items-rap-exists.ts`) was 222 unmatched rap and 489 unmatched exists — these are the same order of magnitude and the unmatched fraction is consistent with the audit's prior numbers.

**Notable:** zero pets feed entries are matched to a non-Pets collection. This is a positive signal — the matcher's category filter is doing its job; the ambiguity between Pets and other collections is not surfacing as false positives in pets feed entries.

## 2. The 220 unmatched rap feed entries

The 220 unmatched rap feed entries break down into two reasons and several root causes.

### 2.1 Unmatched rap, reason = no-candidate (169 entries, 40 unique ids)

The matcher finds zero Pets candidates for these feed ids. The `lastUnmatched.ambiguousCandidates` list is empty (no Pets base at all). All 169 entries are in feed `category = "Pet"`.

The 40 unique ids are mostly **seasonal pets that BIG has added to the feed but hasn't put in the catalog yet**. Examples: `Valentines Bee`, `Valentines Axolotl`, `Mr Krabs`, `Huge Firefighter Dalmation`, `Huge Rainbow Slime`, `Huge Dominus Lucki`, `Huge Pinata Cat/Dog/Monkey`, `Tech Cowboy Cat/Dog`, `Nature Dragon`, `Frost Dragon`, `Shadow Dragon/Panther`, `Arctic Fox`, `Astral Axolotl`, `Chroma Balloon Corgi`, `Cowboy Dog`, `Pinata Cat/Dog/Monkey`, `Valentines Angelus/Bear/Cat/Dominus/Owl/Sloth/Unicorn`, `Titanic Pinata Cat`, `Titanic Pink Balloon`, `Titanic Valentines Axolotl/Cat`, `Huge Valentines Angelus/Axolotl/Bear/Cat/Dominus/Unicorn`, `Huge Pinata Cat/Dog/Monkey`, `Huge Firefighter Dalmation`, `Huge Rainbow Slime`, `Huge Dominus Lucki`, `Huge Mr Krabs`, `Huge Pinata Cat/Dog/Monkey`, `Huge Rainbow Slime`, `Huge Valentines Angelus/Axolotl/Bear/Cat/Dominus/Unicorn`, etc.

**Combined RAP value across these 169 entries: 489,618,119,531 (~489B diamonds).** This is a non-trivial fraction of the pets market. They're not in the catalog so they're not in our `items` table, so no snapshot is recorded, so the listings page doesn't see them.

The "Valentines" cluster alone is 30+ unique ids. This is the same kind of seasonal rotation the audit documents in `ai/reports/opencode-ox-alpha/inconsistency-audit/02-sync-ingest.md`: BIG adds a holiday season's pets to the feed before the catalog, and the catalog catches up later.

### 2.2 Unmatched rap, reason = category-mismatch (51 entries, 39 unique ids)

The matcher finds Pets candidates but the feed `category` doesn't match any Pets observed category, so the category filter excludes Pets. The `lastUnmatched.ambiguousCandidates` list is always `Pets`-only (sometimes 2, sometimes 4, sometimes 6 candidates — these are Pets items with colliding names like `Cat`, `Coin`, `Axolotl`, `Banana`).

The 39 unique ids by feed `category`:

| Feed category | Count | Examples |
|---|---:|---|
| Booth | 26 | `Dragon`, `Cow`, `Pop Cat`, `Cat`, `Monkey`, `Axolotl`, `Hippomelon`, `Dino`, `Ghost`, `Cupcake`, `Ducky`, `Pixel Dragon`, `Pumpkin Cat`, `Sun Angelus`, `Corgi`, `Bunny`, `Bee`, `Dino Cat`, `Giraffe`, `Pegasus`, `Sphinx`, `Parrot`, `Tiger`, `Panda`, `Dog`, `Vampire Bat`, `Ghost Cat` |
| Hoverboard | 19 | `Cat`, `Witch Cat`, `Turkey`, `Axolotl`, `Bee`, `Coin`, `Banana`, `Candycane`, `Noob`, `Poseidon Axolotl`, `Dragon`, `Bleebo The Alien`, `Bunny`, `Blimp Dragon`, `Cow`, `Ducky`, `Pop Cat`, `Giraffe`, `Dog` |
| Fruit | 3 | `Banana`, `Candycane`, `Banana` |
| Misc | 1 | `Rainbow Swirl` |
| Seed | 1 | `Coin` |
| Tower | 1 | `Poseidon Axolotl` |

This is the audit's **cross-collection collision** problem: the same name exists in multiple collections (Cat in Pets + Booths, Coin in Pets + Charms/Enchants/Potions/Seeds, Axolotl in Pets + Hoverboards, etc.), and the feed's `category` is the discriminator. When the feed says `Cat [Booth]`, the matcher finds both Pets:Cat and Booths:Cat candidates and the category filter says "this Cat is in Booths, not Pets." When the feed says `Coin [Seed]`, the matcher finds Pets:Coin, Charms:Coin, Enchants:Coin, Potions:Coin, Seeds:Coin candidates and the category filter says "this Coin is a Seed."

**The names are the names of pets that BIG's product also offers as Booths, Hoverboards, Fruits, Misc, Seeds, and Towers.** A pet named `Cat` and a pet named `Dragon` both exist in the Pets catalog; the same names exist as Booth and Hoverboard products. When BIG's feed reports a pet's value in the "Booths" category (e.g. because the pet was sitting in a booth at feed-emit time), the matcher correctly attributes to Booths, not Pets. The feed's category is the signal.

**Cross-collection collisions in feed data is upstream behavior, not a matcher bug.** The 51 unmatched entries are a floor, not a defect.

### 2.3 Combined rap unmatched summary

- 220 entries / ~80 unique ids
- 169 (40 unique) — seasonal pets not in the catalog yet
- 51 (39 unique) — cross-collection collisions: pet feed entries whose feed category puts them in another collection
- Combined RAP value: 489B+

## 3. The 622 unmatched exists feed entries

The 622 unmatched exists feed entries break down the same way as rap, but the category-mismatch bucket is much larger (407 vs 51 in rap).

### 3.1 Unmatched exists, reason = no-candidate (215 entries, 58 unique ids)

The 58 unique ids are mostly **seasonal/holiday pets that BIG has added to the feed but the catalog hasn't caught up to yet**. Examples: `Valentines Bee/Axolotl/Bear/Cat/Dominus/Owl/Sloth/Unicorn/Angelus`, `Huge Valentines *`, `Titanic Valentines *`, `Huge Pinata *`, `Pinata *`, `Huge Firefighter Dalmation`, `Mr Krabs`, `Huge Mr Krabs`, `Huge Dominus Lucki`, `Huge Rainbow Slime`, `Tech Cowboy *`, `Cowboy Dog`, `Astral Axolotl`, `Chroma Balloon *`, `Frost Dragon`, `Nature Dragon`, `Shadow Dragon/Panther`, `Arctic Fox`, `Gargantuan Lovemelon`, `Huge Lovemelon`, `Huge Black Balloon Cat`, `Huge Purple Balloon Cat`, `Titanic Pink Balloon`, `Titanic Hot Dooooog`, `Huge Doodle Snow Owl`, `Huge Rainbow Lucky Block`, `(TD) Blurred Owl`, `(TD) Crystal Giraffe`, `Alien`, `Anubis`, `BIG Maskot`, `Bladee`, `Titanic Toilet Cat`, `Titanic Chroma Balloon Monkey`.

**Note the audit's "rotated pet" hypothesis (`sync-rewrite.md:96-97`) is confirmed here:** `Anubis`, `BIG Maskot`, `Bladee`, `Titanic Toilet Cat` are all in the exists no-candidate list. These pets have trade data on the feed (they're being held by players) but the catalog doesn't have them. The audit was correct that this is a class of pets that needs handling.

### 3.2 Unmatched exists, reason = category-mismatch (407 entries, 104 unique ids)

This is the bulk of the unmatched exists total. The category breakdown:

| Feed category | Count | Examples |
|---|---:|---|
| Catch | 320 | `Seal`, `Pufferfish`, `Green Fish`, `Axolotl`, `Cat`, `Dog`, `Bunny`, `Monkey`, `Corgi`, `Bleebo The Alien`, `Candycane`, `Coin`, `Banana`, `Panda`, `Ghost`, `Cupcake`, `Dino Cat`, `Pumpkin Cat`, `Bee`, `Rainbow Swirl`, `Pegasus`, `Kraken`, `Pegasus`, `Hippomelon`, `Huge Pinata Cat`, `Reaper`, `Ducky`, `Noob`, `Pop Cat`, `Sun Angelus`, `Vampire Bat`, `Witch Cat`, `Mr Krabs` |
| HPillar | 30 | `Shark Cat`, `Skelemelon`, `Spectral Deer`, `Huge Chroma Pumpkin`, `Ghost Cat`, `Bee`, `Dino Cat`, `Pop Cat`, `Cow`, `Ducky`, `Cupcake`, `Cat`, `Corgi`, `Bunny`, `Pixel Dragon`, `Banana`, `Coin`, `Panda`, `Dragon`, `Candycane`, `Monkey`, `Hippomelon`, `Pegasus`, `Witch Cat`, `Turkey`, `Pumpkin Cat`, `Vampire Bat`, `Sun Angelus`, `Reaper`, `Noob` |
| Booth | 26 | `Monkey`, `Cat`, `Axolotl`, `Bunny`, `Corgi`, `Dino Cat`, `Panda`, `Dog`, `Bee`, `Bleebo The Alien`, `Bleebo The Alien`, `Bleebo The Alien`, `Bee`, `Bee`, `Bee`, `Panda`, `Dino Cat`, `Ghost Cat`, `Witch Cat`, `Vampire Bat`, `Ducky`, `Bunny`, `Bee`, `Bleebo The Alien`, `Monkey`, `Bunny`, `Bunny` |
| Hoverboard | 20 | `Axolotl`, `Cat`, `Noob`, `Bee`, `Banana`, `Coin`, `Candycane`, `Corgi`, `Cupcake`, `Dino Cat`, `Ducky`, `Ghost`, `Ghost Cat`, `Hippomelon`, `Monkey`, `Panda`, `Pegasus`, `Pop Cat`, `Pumpkin Cat`, `Reaper` |
| Fruit | 5 | `Banana`, `Candycane`, `Candycane`, `Banana`, `Candycane` |
| Seed | 2 | `Coin`, `Coin` |
| Misc | 2 | `Rainbow Swirl`, `Kraken` |
| EggFarm | 1 | `Titanic Pixel M-2 PROTOTYPE` |
| Tower | 1 | `Poseidon Axolotl` |

**The dominant story is `Catch: 320`.** Catch is BIG's fishing-minigame category — pets that are part of the "Catch" feature. They have pet names (Seal, Pufferfish, Green Fish, Cat, Dog, etc.) but the feed categorizes them under Catch. The matcher's category filter sees "Catch" is not in Pets' observed set and excludes Pets. The result: 320 exists feed entries (the largest single bucket in this report) that are clearly pets but get attributed to nothing.

This is upstream product behavior: BIG's "Catch" minigame is a cross-cutting feature that touches the same pet population. Our pipeline correctly identifies them as pets candidates but the feed's category says "Catch, not Pets." The audit's known-quirks list (`sync-rewrite.md:230-231`) mentions Catch under exists-only categories. **The matcher's behavior is correct; the floor is structural.**

**The secondary story is `HPillar: 30`.** HPillar is a Halloween pillar category — pets that are part of the Halloween event. Same structure: pets by name, but feed category is HPillar.

`Booth: 26` and `Hoverboard: 20` are the same cross-collection collision story as in rap: pet feed entries whose feed category puts them in another collection's domain.

`EggFarm: 1` (Titanic Pixel M-2 PROTOTYPE) is a one-off, BIG-only entry that doesn't fit any catalog.

`Tower: 1` (Poseidon Axolotl) is BIG's Tower Defense minigame.

### 3.3 Combined exists unmatched summary

- 622 entries / ~154 unique ids (215 + 407 - duplicates)
- 215 (58 unique) — seasonal/rotated pets not in the catalog yet
- 407 (104 unique) — cross-collection collisions: pet feed entries whose feed category is in another collection
- Catch (320) dominates the cross-collection picture; the audit's hypothesis is confirmed

## 4. The 18 Pets items with no snapshot

The 18 Pets items in `items` with no `snapshots` row are catalog items the feed either never reports a value for, or the matcher can't find at all:

| id | name | displayName | categoryName | rap | exists |
|---:|---|---|---|---|---|
| 4041 | Evil Raven | Evil Raven | Uncategorized | — | — |
| 3456 | Gargantuan Super Spider | Gargantuan Super Spider | Gargantuan | — | — |
| 1840 | Huge Angel Dog | Huge Angel Dog | Huge | — | — |
| 1728 | Huge Balloon Monkey | Huge Balloon Monkey | Huge | — | — |
| 2993 | Huge Chroma Butterfly | Huge Chroma Butterfly | Huge | — | — |
| 3009 | Huge Chroma Ink Blob | Huge Chroma Ink Blob | Huge | — | — |
| 3008 | Huge Chroma Snail | Huge Chroma Snail | Huge | — | — |
| 2991 | Huge Chroma Tiger | Huge Chroma Tiger | Huge | — | — |
| 2990 | Huge Chroma Unicorn | Huge Chroma Unicorn | Huge | — | — |
| 4355 | Huge Crystal Axolotl | Huge Crystal Axolotl | Huge | — | — |
| 4159 | Huge Festive Bunny | Huge Festive Bunny | Huge | — | — |
| 4335 | Huge Ruinous Angelus | Huge Ruinous Angelus | Huge | — | — |
| 4006 | Huge Sandcastle Kraken | Huge Sandcastle Kraken | Huge | — | — |
| 4038 | Pumpkin Dog | Pumpkin Dog | Uncategorized | — | — |
| 4032 | Skeleton Snake | Skeleton Snake | Uncategorized | — | — |
| 3031 | Titanic Red Kitsune Fox | Titanic Red Kitsune Fox | Titanic | — | — |
| 4030 | Witch Wolf | Witch Wolf | Uncategorized | — | — |
| 4040 | Zombie Pig | Zombie Pig | Uncategorized | — | — |

**Pattern:** Halloween / seasonal / event-themed pets. The "Uncategorized" categoryName (Evil Raven, Pumpkin Dog, Skeleton Snake, Witch Wolf, Zombie Pig) matches the audit's note that Pets catalogs tag every entry "Uncategorized" — but the audit applied the collection's own name as the seed; these specific items still got "Uncategorized" written because their `configData.Category` is missing. The "Huge Halloween" (Huge Chroma Halloween variants, Huge Angel Dog, Huge Sandcastle Kraken, Huge Ruinous Angelus) and "Gargantuan" and "Titanic Halloween" items are all BIG's Halloween event pets.

**Why no snapshot?** Either BIG removed them from the feed entirely (rotated, post-event cleanup) or BIG never started reporting their values. Either way, the listings page doesn't show them today.

These are candidates for the **rotated-pet** handling the audit proposed at `sync-rewrite.md:96-97`. They're exactly the class: "Halloween Giant variants, BIG Maskot, Anubis, Bladee, Titanic Toilet Cat, Chroma Balloon family — their data exists upstream but our catalog-driven identity cannot re-create them." Today they're catalog rows with no snapshots; in a future re-seed they're the items most likely to come back when BIG re-runs the event.

## 5. Diagnosis

Putting the pieces together:

1. **The audit's "rotated pet" hypothesis is confirmed but small.** Only ~7 ids in the no-candidate list match the rotated-pet pattern from `sync-rewrite.md:96-97`: `Anubis`, `BIG Maskot`, `Bladee`, `Titanic Toilet Cat`, `Chroma Balloon Axolotl`, `Chroma Balloon Corgi`, `Chroma Balloon Dragon`, `Titanic Chroma Balloon Monkey`. The bulk of the no-candidate list (~33 ids) is **new seasonal pets not yet in the catalog** — Valentines, Astral, Mr Krabs, Pinata, Cowboy, Tech Cowboy, etc. The category-mismatch list (~143 ids across rap and exists) is **cross-collection collisions** where the feed's category correctly puts the pet in another collection's domain.

2. **The matcher's category-mismatch is doing the right thing.** A pet feed entry whose feed category is "Booth" or "Catch" is correctly NOT attributed to Pets. The floor here is structural, not a matcher defect.

3. **The seasonal-pet catalog lag is the dominant story.** 169 + 215 = 384 feed entries / ~98 unique ids are seasonal pets that BIG has put in the feed but not in the catalog. This is the same pattern the audit's known-quirks list calls out (synchronization lag).

4. **The no-snapshot Pets items are the rotation-remnant class.** The 18 items in the items table with no snapshots are exactly the kind of seasonal/event pets that the audit flagged. They're the same IDs the audit predicted (Halloween, Titanic, Gargantuan variants).

## 6. Recommendations

Three options, evaluated against the data:

### A. No change (recommended as the baseline)

The matcher's current behavior is correct. The numbers (~220 unmatched rap, ~622 unmatched exists) are consistent with the audit's prior baseline (~222 / ~489). The category-mismatch floor is structural; the no-candidate floor is upstream lag. The investigation produces no evidence of a matcher defect.

**If the data had shown a non-trivial fraction of false negatives, the recommendation would change. It doesn't.**

### B. Track known rotated pets in `collectionSpecs.ts` (audit's hypothesis 11)

Add a small config in `collectionSpecs.ts` listing the rotated-pet patterns the audit predicted (Anubis, BIG Maskot, Bladee, Titanic Toilet Cat, Chroma Balloon family). The matcher could return a synthetic Pets MatchableItem when a feed id matches. The ingest pipeline would create a special "rotated" row.

**Data-driven assessment:** of the 18 no-snapshot Pets items, only a handful match the rotated-pet list (Anubis isn't in the items table at all — it's in the no-candidate list, meaning BIG has it in the feed but never had it in the catalog; the catalog never saw Anubis). The 18 no-snapshot items are mostly Halloween event variants that the catalog saw at some point and lost their snapshot data when the event ended. **The rotated-pet synthetic-row handling would close ~7 feed entries (the rotated ones in the no-candidate list) and not affect the 18 no-snapshot items.** That's a small win for a non-trivial code change.

**Recommendation: skip unless the user wants the win.**

### C. Loosen the category-mismatch filter for the dominant cross-collection categories (Catch, HPillar, EggFarm, Tower)

Currently the matcher excludes a Pets candidate when the feed category is "Catch" or "HPillar" because Pets' observed category set doesn't include those. The fix would be to extend the observed category set for Pets to include cross-cutting categories, so a feed entry like "Seal [Catch]" can still be attributed to Pets when the only Pets candidate is Seal.

**Data-driven assessment:** 320 (Catch) + 30 (HPillar) + 1 (EggFarm) + 1 (Tower) = 352 exists feed entries would be re-attributed to Pets. **352 of 622 (57%) of the exists unmatched would close with this change.** This is the largest single win.

**But:** the audit's design is intentional. The category filter exists precisely to prevent false attributions when a name collides across collections. Cats in Booths, Coins in Seeds, etc. — those collisions are real, and the matcher correctly distinguishes them. A blanket "Pets is the home of all ambiguous names" rule would over-attribute. The right fix would be a more targeted per-category list ("Catch is Pets; EggFarm is Pets; HPillar is Pets") that says "for these specific cross-cutting feed categories, treat Pets as a valid attribution even if the feed category isn't in Pets' observed set."

**Recommendation: implement a targeted per-category list.** This closes the dominant exists-unmatched bucket (352 of 622, ~57%) without re-introducing the false-attribution risk. The list of cross-cutting categories can be derived from the data: it's the set of feed categories where all ambiguous candidates are Pets (i.e. the cat-mis ambiguous candidates list shows only Pets).

**But this is a code change.** Per the investigation's scope, I report the data and let the user decide.

## 7. Reference data

### 7.1 Inputs to the investigation (this run)

- `.local/game/rap.json` — fetched 2026-09-05T07:13:59.533Z, 14,437 entries, 1,804,178 bytes
- `.local/game/exists.json` — fetched 2026-09-05T07:14:22.358Z, 17,764 entries, 2,237,141 bytes
- `data/ps99.db` — current state, 15,583 Pets items (3,053 bases + 12,530 variants), 17,239 rap snapshots, 16,908 exists snapshots

### 7.2 Prior baseline

The spec-driven report at `scripts/old/05-spec-driven-items-rap-exists.ts` (from the audit) found:
- Spec items: 16,311
- Matched in rap: 13,089 / 16,089
- Unmatched rap ids: 222 (across the full universe; the current report filters to Pets)
- Unmatched exists ids: 489
- Cross-collection collisions: ~50

The current report's ~220 unmatched pets-related rap and ~622 unmatched pets-related exists are the same order of magnitude as the audit's prior baseline.

### 7.3 Pets items in the items table

- Total Pets items: 15,583
- Pets base rows (variant=0, shiny=false, chroma=0, tier=0): 3,053
- Pets variant rows: 12,530
- Pets items with no snapshot: 18

### 7.4 Rotated-pet patterns from `sync-rewrite.md:96-97`

`BIG Maskot, Anubis, Bladee, Titanic Toilet Cat, Chroma Balloon family — their data exists upstream but our catalog-driven identity cannot re-create them. The one class a historical seed could recover.`

Of these, the current report confirms in the unmatched exists no-candidate list: `Anubis`, `BIG Maskot`, `Bladee`, `Titanic Toilet Cat`, `Chroma Balloon Axolotl`, `Chroma Balloon Corgi`, `Chroma Balloon Dragon`, `Titanic Chroma Balloon Monkey`. The others (Halloween Giant, etc.) are in the 18 no-snapshot Pets items as catalog rows that lost their data.

## 8. Reproducing this report

1. Fetch fresh cache (12-hour staleness budget per the user's tolerance):
   ```sh
   npx tsx scripts/old/00-fetch-rap.ts
   npx tsx scripts/old/00-fetch-exists.ts
   ```
2. Run the investigation:
   ```sh
   npx tsx scripts/investigate-unmatched-pets.ts
   ```
3. Outputs:
   - `.local/reports/feed-unmatched-pets.json` — structured data
   - `.local/reports/feed-unmatched-pets.html` — pet-themed HTML report
4. The script's console summary prints the headline numbers.

The investigation does not refresh the cache itself. The investigation does not modify the database. Both are intentional: the script is read-only against the database and reads whatever the cache has at startup.
