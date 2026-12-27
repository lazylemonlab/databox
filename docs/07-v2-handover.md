# Databox v2 — progress and handover

Handover note for the remaining v2 phases. Target spec:
`../Databox v2 architecture direction.md` (phases in §10, checks in §11).

## Done and validated

- **Phase 0** — `pipeline/commands/audit.js`, `npm run audit` (read-only bucket profile).
- **Phase 1** — v2 record shape `{k,n,c,a?,g,x?,s}` (no `t`), one file per city:
  `lib/emit.js` writes `latest.json` → `r/<release>/index.json` → `f/<city>-<hash8>.json`.
  `validate`/`inspect`/`upload`/`doctor`/`build` rewritten; `shard.js` retired.
  `normalize.js`: `fold()` (search matching) + `stripNonLatin()`. **English-only names**
  (non-Latin dropped).
- **Mobile** — `types/domain.ts` (`CityEntry` = `center/file/bytes/count/sha256`),
  `services/geo.ts` (latest → index → city file, in-memory cache),
  `services/placeSearchCore.ts` (pure, dependency-free search) + `placeSearch.ts` (fetch wrapper),
  `place-field.tsx` subtitle `parent, city`, `create.tsx` / `edit.tsx` mapping for area parents.
  `config.ts` no longer pins a dataset version.
- **Phase 3 (§4)** — wider extract, cleanup, assignment, merge:
  - `lib/extract.js` keeps `addr:full`, `addr:street`, `addr:place`, `addr:suburb`,
    `addr:neighbourhood`, `alt_name`, `old_name`, `official_name`, `wikidata`; computes
    `areaM2` (closed ways + joined relation rings); builds `alt` (for `x`) and `addr`.
  - `config/extract.json`: `when` values accept `"*"` (any value); a new top-level
    `exclude` list is checked before any rule (ATMs, toilets, parking, benches, bus
    stops/shelters, waste, farmland). Rules widened to `place`, `junction`,
    `highway` (signals/junctions), `railway=station`, `amenity`, `shop`, `leisure`,
    `tourism`, `historic`, `office`, `landuse`, `building`.
  - Cleanup via `normalize.js` `cleanName()`: drop URL / phone / >60 chars, strip
    emoji, fix ALL-CAPS, Latin only. Alternates are emitted as `x` (merged across
    duplicates, never repeating `n`).
  - `config.js` `findBuckets()`: a point inside several metro boxes, or within
    `assignment.metroCopyRadiusM` (2 km) of one, is copied into each; state
    fallbacks only take what no metro claims.
  - `emit.js` `cityCenter()`: city `center` = middle of the densest 1 km cell.
  - Merge (`assemble.js` `mergeDuplicates`): ≥ 85% similar after `tokenAliases` +
    `dropTokens` within 200 m (places) / 1500 m (areas); numbers never merge;
    survivor = manual → most-mentioned spelling → richer/polygon.
- **Phase 4 (§5, §6)** — major localities + parents:
  - `lib/localities.js`: `applyNameRule` (5.1, now also `X Phase N|Stage N|Extension`
    as localities under X), `mineLocalities` (5.2), `scoreLocalities` (5.3, incl. the
    <3-median-mentions fallback), `selectMajorLocalities` (5.4: eligible, gap rule,
    dense-cell pass, 90% coverage loop, state buckets at 5 km / 15 km). Losing
    junction-named areas are demoted to places; mined candidates become area records.
  - `lib/parents.js`: §6 rules 1–6 for areas and places, including the **address
    vote** (places within 600 m, ≥ 5 mentions, ≥ 30% share, within 5 km). Areas get
    `a` = major locality; places get `locality, major` (or `major`); never repeats a
    name; no "Near" prefix.
  - `assemble.js` emits `a` on non-major areas, major areas have none, areas'
    `s` = 100 × the 5.3 score; a final pass merges same folded name + same `a`
    within 500 m (§11).
  - `validate.js` enforces §11: major has no `a` / others have one, parents are
    areas of the same city, the last parent is a major, no chowk/phata with a base
    nearby is a parent, `x` is Latin, no two records within 500 m share folded
    name + `a`.
- **Phase 5 (§7)** — filter + score:
  - `config/places.json`: the keep classes (`residential`, `education`, `health`,
    `transit`, `retail`, `worship`, `leisure`, `office`, `junction`) as real OSM
    type lists + `nameMatches` regexes + class weights.
  - `config/brands.json`: whole-word brand list (DMart, Decathlon, Zudio, ...).
  - `lib/places.js`: `applyPlaceFilter` keeps a place when it matches a class, or
    `places.nearMentionsKeep` (10) addresses say "near <name>", or it is a brand,
    or its polygon is ≥ `places.largePolygonM2` (10,000 m², farmland excluded), or
    it is a manual `addPlaces` entry. `s = classScore × weight + nearMentionsScore
    × L(near) + largePolygonScore + wikidataScore` (both-sources / confidence = 0
    with Overture off). Caps a city at `limits.maxPlacesPerCity` (30,000) by score.
  - `emit.js`: a city file that would decode above 8 MB drops its lowest-`s` places
    (binary search on the count) instead of failing.
  - Build report now carries `placeTypes`, `placeClasses`, `droppedTypes`,
    `droppedPlaces`, `cappedPlaces`, `keptPlacesByCity`, `cappedByCity`,
    `counts.droppedForSize`.
- **Phase 6 (§11)** — all cities:
  - `lib/report.js`: every build writes `report.md` into the output folder —
    per city: records, areas (majors), places, gz/decoded bytes, share of places
    within the coverage radius of a major (3 km metro / 15 km state, target 90%)
    and the top 50 major localities; India Post is reported as skipped (D5); the
    previous release in the folder and any count change ≥ 1%.
  - `build.js`: §11 count guard — refuses to write a release when any city in the
    previous release loses more than 20% of its records, unless `--allow-drop`.
  - Full all-India build + validate PASS: **680,476 records** (308,129 areas —
    6,849 major localities, 1,023 of them mined — and 372,347 places) in 115 city
    files, 12.7 MB gzipped, 233 s, ~800 MB RAM. 341,271 places dropped by §7,
    66,052 capped in `kl-rest` (96,052 kept places → 30,000), 0 dropped for 8 MB.
  - Full-build fixes found by validate (Pune alone was clean):
    - `parseParent()` in `parents.js`: area names may contain commas (OSM has
      `Gorakhpur, Jabalpur`), so `a` is parsed against the city's area names
      instead of `split(', ')` (validate + report use it).
    - the §11 final merge runs areas + places together (area wins) and folds with
      the city's `tokenAliases`; dropped **area** names are renamed in every `a`
      (place renames never touch `a`).

### Checks
- `node --test pipeline/test/` → **74/74 pass** (added: cleanup, merge radii,
  metro copy, mining, selection, parents, address vote, place filter/score,
  size trim, report + count guard, comma-named parents, area/place merge).
- Full all-India build (`2026-12-26-5`) + validate **PASS — 9,551,137 checks**
  across 115 cities; 680,476 records, 12.7 MB gzip.
  Coverage: median 90.9% of places within the coverage radius of a major; 51 of
  115 cities under the 90% target — thin-OSM metros (`rajkot` 49%, `asansol` 55%,
  `udaipur` 56%, `ajmer` 57%, `jalandhar` 57%) and small island/state buckets.
- Real Pune build+validate PASS: **10,411 records** (404 areas — 86 major, 319
  localities — and 10,007 places; 8,416 places dropped by §7), 198 KB gzip, 113 s.
  97.5% of places within 3 km of a major (target 90%); city center
  `[18.5636, 73.805]`. Kept classes: residential 4,012, health 1,563, education
  1,002, office 866, leisure 863, worship 612, retail 290, junction 183, transit 64.
- Pune tests, run through the app's own `placeSearchCore.ts` on the built file:
  - `wakad chowk` → place `Wakad Chowk [Wakad]` ✅
  - `sutarwadi` → area `Sutarwadi [Paud]` ✅ (the OSM `place=village` at
    18.51513,73.65584 — 13 km west of the Pashan-area Sutarwadi, which OSM maps
    only as a bus stop, `Sutarwadi Road` and `Sutarwadi Hill`)
  - `dhayari phata` → place `Dhayari Phata [Dhayari]` ✅
  - `hinjawadi` → area `Hinjewadi` first ✅ (1-edit fuzzy); `Hinjewadi Phase 1/2/3`
    all under Hinjewadi ✅
  - `dmart aundh` → `DMart [Mahadji Shinde Marg, Aundh]` ✅ (context match);
    `dmart wakad` → 0 results because OSM has no DMart in Wakad.
- Mobile `tsc --noEmit` → 0 errors (unchanged this session).

## Decisions taken
- D1 **English-only**: non-Latin names dropped (no transliteration).
- D2 state `-rest` keeps rectangle bboxes (real `admin_level=4` polygon still open).
- D4 Overture **off** (OSM only). D5 India Post **skipped**. D6 release id `YYYY-MM-DD-N`.
- D7 caps: 8 MB decoded per city, 30,000 places per city.
- Search: **no stop-word ("near") handling**.
- D8 **no `Near <name>`**: rule 6 writes the plain nearest major name (user call).
- D9 `tagWeights.manual` = 0.1: a curated `addAreas` point has no OSM place tag, so it
  becomes a major only on density/mentions, not on the tag alone.
- D10 when the 5.3 fallback score is in use (median mentions < 3) the 5.4 gap rule uses
  the wide gap for every candidate — `mentions >= 3 * median` would otherwise be
  trivially true and let 500 m hubs through. Pune uses the fallback (thin addresses).
- D11 **no curation for Sutarwadi**: OSM's Pune record is the `place=village` at
  18.51513,73.65584 (node 9935589028), which the build already emits as
  `Sutarwadi` under `Paud`. The Pashan-area Sutarwadi is not an OSM place.
  `config/cities/pune.json` `addAreas` stays empty.
- D12 alternates from `alt_name`/`old_name`/`official_name`/`name` are kept in `x`
  (search only) and merged across duplicates.
- D13 `junction` is a keep class: §5.1 chowks/phatas and `junction=*` /
  `highway=traffic_signals` features (the §2 sample keeps `Wakad Chowk`).
- D14 `nameRule.localityBaseRadiusM` = 6000 (phases of an area are much larger than a
  chowk's base; `Hinjewadi Phase 2` is 3.2 km and `Phase 3` 5.4 km from Hinjewadi).
- D15 a name-rule locality (`X Phase N|Stage N|Extension`) is never selected as a
  major — §5.1 puts it under X by definition.
- D16 manual `addPlaces` entries are always kept (`places.manualWeight` = 1.0).
- D17 `Deccan` is not renamed to `Deccan Gymkhana`: `pune.json` maps
  `"deccan": "Deccan"` (user edit) and `"deccan gymkhana": "Deccan Gymkhana"`.
- D18 the 90% coverage target is reported per city (with the §5.4 radius: 3 km
  metro, 15 km state) but is not a build failure; thin-OSM metros stay below it.
- D19 the >20% count guard compares against the release `latest.json` points at in
  the same output folder, only for cities present in both; `--allow-drop` overrides.

## Known data points (not bugs)
- Pune has two `Pimpri-Chinchwad` majors: `pune.json` `names` maps pimpri / chinchwad /
  pcmc to one name, and those OSM features are ~5 km apart (area merge radius 1.5 km).
  Either map them to separate names or accept the twin rows.
- `Balewadi High Street` is a major (590 places under it): many addresses name it, so
  §5.3 ranks it above Balewadi itself.
- Pune's OSM has one `Sutarwadi` (village near Paud). The Pune test "sutarwadi sits
  under Pashan" is about the Pashan-area Sutarwadi, which OSM does not map as a place.
- `kl-rest` keeps ~96,000 places before the 30,000 cap; the cap drops the lowest `s`.
- 114 of 115 city files use the §5.3 fallback score (OSM addresses are thin
  India-wide); only Pune has enough mentions for the normal formula.
- OSM has comma-named areas (`Gorakhpur, Jabalpur`, `Colony, Kaliyadukkam`); `a`
  stays plain text and is parsed against the city's area names.

## Remaining work

### Phase 2 remainder (small)
- App: persistent cache (AsyncStorage keyed by `sha256`) + daily `latest.json` check
  (≤ once/day) + 429 retry/backoff; `upload --prune` (keep last 3 releases);
  update `README.md` + `docs/06-extraction-rules.md` + `docs/07-city-overrides.md`
  to the v2 layout and rules.
- `roomingo-web` still reads the old shard layout — update it before deleting `v2026-12`.
- Publish: `dist/` holds release `2026-12-26-5` (full); `npm run upload --dry-run`
  then `upload`. Old `v2026-12/` shards on R2 stay for installed apps.

## Key files
- `config/pipeline.json` — all numbers/weights (nameRule, assignment, parents,
  localities, mining, dedupe, places, limits).
- `config/places.json` — keep classes (OSM types + name regexes + weights).
- `config/brands.json` — brand list that keeps a place.
- `pipeline/lib/{emit,assemble,extract,localities,parents,places,report,normalize,config}.js`.
- `pipeline/commands/{audit,build,validate,inspect,upload,doctor}.js`.
- Tests: `pipeline/test/{audit,emit,pipeline,tools,rules,normalize,localities,parents,places,report}.test.js`.
- Mobile: `src/services/{geo,placeSearch,placeSearchCore}.ts`.
