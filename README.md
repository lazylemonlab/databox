# databox

Offline **all-India locality dataset** for the LazyLemon Labs apps.

OpenStreetMap (`india-latest.osm.pbf`) -> one gzipped JSON file per city -> Cloudflare R2.
This repo holds the pipeline only: config, extraction, build, validation, publishing.

```text
config/cities.json       metro buckets + state fallback buckets (bboxes, default names)
config/extract.json      which OSM tags become records
config/pipeline.json     every number: name rules, assignment, major localities, limits
config/places.json       which places are kept and how they score
config/brands.json       brand names that keep a place
config/overrides.json    common (all-India) name overrides (Shree/Shri, CHS, ...)
config/cities/<id>.json  per-city overrides: display name, spellings, manual areas/places
pipeline/index.js        CLI: doctor | audit | build | validate | inspect | decode | upload
pipeline/lib/            PBF reader, extractor, localities, parents, places, emit, report, R2 client
pipeline/test/           node:test suite (no network, no dependencies)
docs/                    runbook, config reference, R2 setup
```

Nothing generated is committed: `dist/`, `data/`, `readable/`, `*.osm.pbf` and
`.env` are git-ignored.

---

## Dataset layout on R2

```text
latest.json                       # ~70 bytes: { schema, release, index } - written LAST
r/2026-12-26-5/index.json         # release index: tokenAliases + cities[]
f/pune-4a75ea01.json              # one gzipped file per city: { schema, city, records }
f/kl-rest-....json
```

`index.json` (abridged):

```json
{ "schema": 2, "release": "2026-12-26-5", "partial": false,
  "tokenAliases": { "shree": "shri", "apt": "apartments" },
  "cities": [{ "id": "pune", "name": "Pune", "bbox": [18.35,73.62,18.72,74.05],
               "center": [18.53,73.8], "file": "f/pune-4a75ea01.json",
               "bytes": 202877, "count": 10411, "sha256": "..." }] }
```

### Record

```json
{"k":"a","n":"Wakad","c":"pune","g":[18.59831,73.76231],"s":95}
{"k":"p","n":"Shri Residency","c":"pune","a":"Wakad","g":[18.59831,73.76231],"x":["Shree Residency"],"s":41}
```

| field | meaning |
|-------|---------|
| `k` | `"a"` = area (locality / suburb / village), `"p"` = place (society, landmark, ...) |
| `n` | display name |
| `c` | city id (the index entry's `id`) |
| `a` | parent area name; absent on a **major** locality (a top-level area) |
| `g` | `[lat, lon]`, 5 decimals |
| `x` | optional alternate names (search only) |
| `s` | score 0..100: areas rank majors, places rank search results |

Files are stored with `Content-Encoding: gzip`, so `fetch` (React Native,
browsers), `curl --compressed` and the seed script get plain JSON.

### Reading it in an app

```js
const latest = await get(`${base}/latest.json`);        // { index }
const index  = await get(`${base}/${latest.index}`);    // cities + tokenAliases
const city   = index.cities.find((c) => c.id === 'pune');
const { records } = await get(`${base}/${city.file}`);  // whole city, cache by sha256
```

`roomingo-mobile/src/services/placeSearchCore.ts` (copied into `roomingo-web`)
builds the in-memory search index; it mirrors `pipeline/lib/normalize.js` `fold`
and the `tokenAliases` from the index, so a query and a record name compare the
same on both sides.

---

## Commands

Run from the repo root. npm only forwards **flags** after `--`, so put flags
after it: `npm run inspect -- --city pune`. Positional arguments need no `--`:
`npm run decode dist/`. A missing value or an unknown flag exits 2 with a hint.
The same commands also work as `node pipeline/index.js <command> [options]`.

| command | what it does |
|---------|--------------|
| `npm run doctor` | status report (`npm run doctor -- --r2` tests the bucket, `--url` the public URL) |
| `npm run audit -- --city pune` | profile the source PBF for one city (read-only) |
| `npm run build -- --pbf data/india-latest.osm.pbf` | full build into `dist/` (~4 min) |
| `npm run validate` | acceptance checks; non-zero exit on failure |
| `npm run inspect -- --city pune --grep wakad` | look at a city's records |
| `npm run decode dist/` | pretty-printed copy of every `.json` under `dist/` in `readable/` |
| `npm run upload:dry` | print the upload plan (`upload --dry-run`) |
| `npm run upload` | publish: city files, then index, then `latest.json` last |

`npm test` runs the suite. `npm run help` lists every flag.
The walkthrough is [docs/00-runbook.md](docs/00-runbook.md).

---

## Docs

| doc | read it when |
|-----|--------------|
| [docs/00-runbook.md](docs/00-runbook.md) | **start here** - build, check, publish |
| [docs/01-config.md](docs/01-config.md) | you want to change what ends up in the dataset |
| [docs/02-r2-setup.md](docs/02-r2-setup.md) | one-time Cloudflare R2 setup |
