# databox

Offline **all-India locality dataset** for the LazyLemon Labs React Native app.

OpenStreetMap (`india-latest.osm.pbf`) -> gzipped JSON shards -> Cloudflare R2.
This repo holds the pipeline only: config, extraction, build, validation,
publishing. No app code, no backend, no database code.

```text
config/cities.json       metro buckets + state fallback buckets (bboxes, default names)
config/extract.json      which OSM tags become records (the "type" control)
config/overrides.json    common (all-India) name overrides (Shree/Shri/CHS, ...)
config/cities/<id>.json  per-city overrides: display name, spellings, manual areas/places
pipeline/index.js        CLI: doctor | build | validate | inspect | decode | upload
pipeline/lib/            zero-dependency PBF reader, extractor, sharder, SigV4 R2 client
pipeline/commands/       one file per CLI verb
pipeline/test/           node:test suite + a tiny PBF writer used as a fixture generator
docs/                    step-by-step guides (build, R2 setup, publish, CI, troubleshooting)
.github/workflows/       publish-r2.yml.disabled (CI parked; publishing is manual for now)
```

Nothing generated is ever committed: `dist/`, `data/`, `readable/`,
`*.osm.pbf`, `*.sqlite`, `*.duckdb` and `.env` are git-ignored. Git holds code,
config (including per-city overrides) and workflows only.

### Config files

| file | what it controls |
|------|------------------|
| `config/cities.json` | buckets: `id`, default display name `n`, `kind`, `bbox` |
| `config/extract.json` | which OSM tags become records and what `k` / `t` they get |
| `config/overrides.json` | common name, spelling and dedupe-token overrides |
| `config/cities/<id>.json` | per-city `displayName`, spellings, `addAreas`, `addPlaces` |

Details: [docs/06-extraction-rules.md](docs/06-extraction-rules.md) and
[docs/07-city-overrides.md](docs/07-city-overrides.md).

---

## Dataset format

```text
manifest.json                    # root, plain JSON, written LAST on every publish
v2026-12/
  cities.json                    # gzipped JSON array of buckets
  pune/
    wa.json                      # gzipped JSON array: every name starting "wa"
    at.json
    sh/                          # only if the "sh" shard exceeded 60 KB gzipped
      shi.json                   # 3-char split
  mh-rest/                       # state fallback bucket
    ...
```

`v2026-12/cities.json` (gzipped):

```json
[{"id":"pune","n":"Pune & Pimpri-Chinchwad","bbox":[18.35,73.62,18.72,74.05],"split":[]}]
```

`manifest.json` lists every object (`key`, `sha256`, `bytes`, `encoding`) plus
`counts`, `per_city`, `source` (pbf name / size / sha256) and `partial`
(`true` only for a single-bucket `--city` build).

### Record

```json
{"k":"a","n":"Wakad","c":"pune","g":[18.59831,73.76231],"t":"place=suburb"}
{"k":"p","n":"Shri Residency","c":"pune","a":"Wakad","g":[18.59831,73.76231],"t":"building=apartments"}
```

| field | meaning |
|-------|---------|
| `k` | `"a"` = area / locality, `"p"` = place (society, apartment block, landmark) |
| `n` | display name, alias-canonicalised at build time |
| `c` | canonical bucket slug (same as the folder name) |
| `a` | **only on `"p"`**: parent area name; always present and always resolvable |
| `g` | `[lat, lon]`, 5 decimals (~1.1 m), always inside India |
| `t` | source tag: `place=*`, `landuse=residential`, `building=*`, `amenity=college\|university`, `junction=*`, `highway=traffic_signals\|motorway_junction\|mini_roundabout`, `addr:suburb`, `addr:neighbourhood`, or `manual` |

No GPS columns, no scope columns: every entry is an area or a place, and every
place carries its parent area. Full rules:
[docs/06-extraction-rules.md](docs/06-extraction-rules.md).

### Resolving a shard in the app (must match `pipeline/lib/normalize.js`)

```js
const key2 = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
                 .toLowerCase().replace(/[^a-z0-9]/g, '')
                 .padEnd(2, '_').slice(0, 2);          // key3 = same, .slice(0, 3)

const city  = cities.find((c) => c.id === slug);
const split = city.split.includes(key2);

const url = split
  ? `${base}/${version}/${slug}/${key2}/${key3}.json`
  : `${base}/${version}/${slug}/${key2}.json`;
```

Shards are stored with `Content-Encoding: gzip`, so any client that honours the
header (`fetch` in React Native, `curl --compressed`, browsers) gets JSON
directly. If yours does not decompress, `gunzip` the body yourself.

### Where `version` comes from

`version` is a path segment (`v2026-12`), so the app needs to know it. Two ways
today:

1. **Pin it in app config** (`base` + `version`). Simple, and you control exactly
   which dataset a build of the app reads - but a new dataset version means
   shipping new app config.
2. **Read `<base>/manifest.json`** and use its `version` field. No app change
   per publish, but that file is a few MB for all-India (one entry per object),
   which is heavy on a phone.

A ~60-byte root pointer file (e.g. `latest.json` -> `{"version":"v2026-12"}`)
would make option 2 cheap. **It is not implemented yet** - decide before the
first publish if you want it.

---

## Commands

| command | label | what it does |
|---------|-------|--------------|
| `node pipeline/index.js doctor` | READ-ONLY | where am I? status report (+ `--r2`, `--url`) |
| `node pipeline/index.js build --pbf data/india-latest.osm.pbf` | LOCAL | extract -> shards in `dist/` (+ `--city`, `--version`, `--out`, `--quiet`) |
| `node pipeline/index.js validate` | READ-ONLY | acceptance checks; non-zero exit on failure |
| `node pipeline/index.js inspect --city pune --grep wakad` | READ-ONLY | look inside a build (+ `--shard`, `--all`, `--limit`) |
| `node pipeline/index.js decode dist/v2026-12/pune/wa.json` | LOCAL | write a pretty-printed copy into `readable/` (overwrites; also takes a directory) |
| `node pipeline/index.js upload --dry-run` | READ-ONLY | print the upload plan, no network |
| `node pipeline/index.js upload` | **REMOTE WRITE** | publish to R2: shards, then `cities.json`, then `manifest.json` last |
| `node pipeline/index.js upload --prune` | **REMOTE DELETE** | also delete remote objects the new manifest does not list |

`npm test` runs the whole suite (no network, no dependencies).
`node pipeline/index.js help` prints every flag.

Only the last two lines change what the app can download. The ordered
walkthrough, with timings and "safe to cancel?" for each step, is
[docs/00-runbook.md](docs/00-runbook.md).

---

## Docs

| doc | read it when |
|-----|--------------|
| [docs/00-runbook.md](docs/00-runbook.md) | **start here** - what to run, in what order, and what is safe to cancel |
| [docs/01-local-build.md](docs/01-local-build.md) | you want a build on your laptop and want to see the output |
| [docs/02-r2-setup.md](docs/02-r2-setup.md) | you are ready to store the dataset in Cloudflare R2 (no domain needed) |
| [docs/03-publish.md](docs/03-publish.md) | you want to push a build to R2, verify it, and roll back if needed |
| [docs/04-github-actions.md](docs/04-github-actions.md) | you want CI to build and publish for you |
| [docs/05-troubleshooting.md](docs/05-troubleshooting.md) | a step failed and you need to know what to check |
| [docs/06-extraction-rules.md](docs/06-extraction-rules.md) | you want to change what ends up in the dataset |
| [docs/07-city-overrides.md](docs/07-city-overrides.md) | you want to rename a city or add/correct records for one city |

Each guide is independent and stops at a checkable milestone, so you never have
to reach the end to have something useful.
