# 01 - Config and rules

Everything the build does is decided by `config/`. Change a file, rebuild,
validate — nothing else.

| file | what it controls |
|------|------------------|
| `config/cities.json` | the buckets: `id`, default display name, `kind` (`metro` / `state`), `bbox` |
| `config/extract.json` | which OSM tags become candidate records, and whether they are `a` or `p` |
| `config/pipeline.json` | every threshold and weight (name rules, parents, major localities, mining, dedupe, limits) |
| `config/places.json` | which places survive into the city file and how they score |
| `config/brands.json` | brand names that keep a place even without a listed class |
| `config/overrides.json` | all-India name/spelling overrides and search-token aliases |
| `config/cities/<id>.json` | per city: display name, spellings, `addAreas`, `addPlaces` |

Each file starts with a `notes` array that explains its own fields.

## What the build does

1. **Extract** — read `--pbf`, keep named features that match a rule in
   `extract.json` (and are not in its `exclude` list). Areas come from
   `place=*`, `junction=*` and `highway=traffic_signals|motorway_junction`;
   places from the other rules.
2. **Clean up** — fold spelling variants, apply `overrides.json` and the city's
   `names` map, strip non-Latin names.
3. **Major localities** — pick the areas that are *majors* (no parent): OSM
   place tags (`tagWeights`), how often addresses mention the name (mined names
   need `mining.minPlaces`), and density; §5.4 gap rules and a coverage loop
   that lowers the threshold until `coverageTarget` of places are within
   `cellCoverRadiusM` (3 km metro, 15 km state) of a major or `baseScoreFloor`
   is reached. Thin data (median mentions < `fallbackMedianMentions`) uses
   `fallbackWeights`.
4. **Parents** — every area gets the nearest major within `nearestMajorRadiusM`;
   every place gets its area from an address mention, a name match, or the
   nearest area (`parents.*`). A name like `X Phase 2` sits under `X`.
5. **Places** — keep a place if it matches a class in `places.json`, or
   `nearMentionsKeep` addresses say "near <name>", or it is a brand, or its
   polygon is large and not farmland. `s` = class weight + signals in
   `pipeline.places.score`; areas carry `s` from step 3.
6. **Emit** — one gzipped file per city: areas first (majors, then the rest),
   then places, sorted by score; `maxPlacesPerCity` (30,000) keeps the best,
   `maxCityDecodedBytes` (8 MB) trims further if needed. `report.md` and
   `build-report.json` are written next to `latest.json`.

## Common edits

| I want to... | edit |
|--------------|------|
| rename a city or change its bbox | `config/cities.json` (the `id` is the file/URL slug — changing it is a breaking change) |
| rename an area/place for one city | `config/cities/<id>.json` → `names` (key: folded name → display name) |
| add an area or place OSM does not have | `config/cities/<id>.json` → `addAreas` / `addPlaces` |
| fix a spelling for the whole country | `config/overrides.json` |
| keep/drop a whole kind of place | `config/places.json` (`types` / `nameMatches`) |
| tune major localities or limits | `config/pipeline.json` |

Then `build` → `validate`. `audit --city <id>` profiles the source PBF if you
want to know what OSM actually contains before changing a rule.

## Decisions worth knowing

- English-only names (no transliteration). Overture and India Post are not used.
- `placeSuffixes` (chowk, phata, naka, ...) keep a name within `baseRadiusM`
  (3 km) of the locality it names; `localitySuffixes` (phase, stage,
  extension) within `localityBaseRadiusM` (6 km) and are never majors.
- A curated `addAreas` point carries no OSM tag (`tagWeights.manual` = 0.1), so
  it becomes a major only on density/mentions.
- Names are stored as written; search folds both sides with `tokenAliases`
  (`shree` → `shri`, `apt` → `apartments`, ...) from `index.json`.
- The 90% coverage target is reported, not enforced; the >20% record-count
  guard against the previous release is enforced (`--allow-drop` overrides).

## Known data points (not bugs)

- 114 of 115 cities use the fallback major-locality score: OSM addresses are
  thin India-wide, so mention counts rarely reach the normal formula.
- 51 of 115 cities are under the 90% coverage target — thin-OSM metros
  (`rajkot` 49%, `asansol` 55%, `udaipur` 56%) and small state buckets.
- `kl-rest` keeps ~96,000 places before the 30,000 cap; the lowest `s` go.
- OSM has comma-named areas (`Gorakhpur, Jabalpur`); `a` is plain text and is
  parsed against the city's area names (`lib/parents.js` `parseParent`).
- A few OSM places are named `.` or `..`; they pass the filter.
