# 01 - Build the dataset on your laptop

**Goal:** a validated build in `./dist` that you can look inside.
Everything here is `LOCAL` or `READ-ONLY` - nothing touches Cloudflare, and
every step is repeatable. You can stop after any step.

> Following a clean machine from zero? Use [00-runbook.md](00-runbook.md) - it
> is this guide plus publishing, in order.

---

## 0. Prerequisites

- **Node 20 or newer** (24 recommended).
- **No `npm install`** - the pipeline has zero dependencies.

Check the whole environment:

```powershell
node pipeline/index.js doctor
```

Expected:

```text
PASS  node - v24.x.x
PASS  config - 115 buckets (80 metro, 35 state), 8 extract rule(s), 3 city override(s)
WARN  source pbf - no .osm.pbf in ./data
WARN  dist - no manifest.json yet
WARN  r2 credentials - missing R2_ACCOUNT_ID, ...
WARN  public url - DATABOX_PUBLIC_URL not set
```

Warnings are fine at this stage. **FAIL is not** - fix that first.

Run the test suite once:

```powershell
npm test
```

Expected: `pass 40`, `fail 0`. If this fails, stop and fix it before building.

---

## 1. Get a source extract

Pick **one**. `data/` is git-ignored, so downloads never land in Git.

### Option A - fast smoke test (36 MB, ~2 s build)

Delhi NCR extract from BBBike:

```powershell
New-Item -ItemType Directory -Force data | Out-Null
Invoke-WebRequest -Uri "https://download.bbbike.org/osm/bbbike/NewDelhi/NewDelhi.osm.pbf" -OutFile data\NewDelhi.osm.pbf
```

**Check:** `Get-Item data\NewDelhi.osm.pbf` -> about 37,000,000 bytes.

### Option B - all-India (1.7 GB, ~90 s build)

```powershell
Invoke-WebRequest -Uri "https://download.geofabrik.de/asia/india-latest.osm.pbf" -OutFile data\india-latest.osm.pbf
```

**Check:** `Get-Item data\india-latest.osm.pbf` -> about 1,720,000,000 bytes.

> Pune is not published as a separate extract, so a `pune` build needs Option B.
> Start with Option A if you only want to see the pipeline work.

---

## 2. Build

```powershell
node pipeline/index.js build --pbf data\NewDelhi.osm.pbf --city delhi --version v-delhi
```

Expected (numbers from a real run):

```text
extract rules: 8 active, keeping tag keys: name, name:en, type, addr:street, addr:suburb, addr:neighbourhood, place, junction, highway, amenity, landuse, building
pass A (relations): scanned 6772, candidates 950, kept 5003
relation members needed: 2852 ways, 321 nodes
pass B (ways): scanned 695073, candidates 3663, member-only ways 2792
pass C (nodes): scanned 3466532, coords kept 56012, node features 1449
extracted 6,062 candidate features
assembled 1,439 areas + 4,257 places in 1 buckets (deduped 203 areas, 185 places; manual 0 areas + 0 places)
done: 5,696 records (1,439 areas, 4,257 places) in 522 objects, 182.4 KB gzipped
manifest: ...\dist\manifest.json
```

**Check:**

```powershell
Get-ChildItem dist\v-delhi\delhi | Select-Object -First 5 Name, Length
Get-Content dist\manifest.json | Select-Object -First 25
```

Things to know:

- `--version` defaults to `vYYYY-MM` (UTC) and **becomes a folder name and a URL
  segment**: `dist\v2026-12\` -> `https://<base>/v2026-12/pune/wa.json`.
- **Re-running a build with the same version deletes and rewrites that one
  folder.** Other version folders in `dist\` are left untouched - they are your
  rollback material. Nothing is ever cleaned up automatically.
- `dist\manifest.json` is rewritten by every build and always points at the
  version that build produced. It is the only file `upload` reads.
- `--city <id>` builds **one** bucket and marks the manifest `"partial": true`.
  It is a smoke test; `upload` refuses to publish it
  (see [03-publish.md](03-publish.md)).
- Drop `--city` for the full all-India build (all 115 buckets).
- `--out <dir>` writes somewhere other than `./dist`.
- Ctrl+C mid-build is safe (`LOCAL`): nothing is published, a re-run starts over.

All-India for reference (1.7 GB extract): **95 s**, 404,929 records
(316,245 areas, 88,684 places) in 17,683 objects, 8.4 MB gzipped.

---

## 3. Validate

```powershell
node pipeline/index.js validate
echo $LASTEXITCODE
```

Expected: `PASS - 72,678 checks passed` (Delhi) and exit code `0`.

If it prints `FAIL`, re-run with `--verbose` to see exactly which check failed,
then look it up in [05-troubleshooting.md](05-troubleshooting.md).
**A failing validate means: do not publish.**

---

## 4. Look inside the build

```powershell
node pipeline/index.js inspect
node pipeline/index.js inspect --city delhi
node pipeline/index.js inspect --city delhi --grep "greater kailash" --limit 8
node pipeline/index.js inspect --city delhi --shard wa
```

`inspect` reads the shards exactly like the app would (gunzip + JSON), so if
`inspect` shows sensible names, parents and coordinates, the dataset is fine.

### Want to read a shard in your editor?

Shard files are **gzipped**, so opening one directly shows binary garbage.
`decode` writes a pretty-printed copy (it overwrites the target, never the
input):

```powershell
node pipeline/index.js decode dist/v2026-12/pune/wa.json
# -> readable/v2026-12/pune/wa.json   (plain, indented JSON)

node pipeline/index.js decode dist/v2026-12          # whole version folder
node pipeline/index.js decode dist/manifest.json     # already plain, still pretty-printed
```

Readable copies land in `readable/` (git-ignored) with paths mirrored relative
to `dist/`, so `pune/wa.json` and `delhi/wa.json` never collide. `--out <dir>`
writes elsewhere, `--verbose` lists every file of a directory walk.

---

## 5. Where you can stop

| after step | what you have |
|------------|---------------|
| 1 | the raw OSM extract in `data/` |
| 2 | shards + manifest in `dist/` you can browse |
| 3 | proof the shards are self-consistent |
| 4 | a feel for the data quality |

Step 4 is also where you decide whether the **extraction rules, bucket names,
spellings and per-city overrides** are what you want. Everything is still local
at this point, so a config change costs one rebuild (95 s) and nothing else.
The decision table is in [00-runbook.md](00-runbook.md) -> "Step 3"; the config
reference is in [06-extraction-rules.md](06-extraction-rules.md) and
[07-city-overrides.md](07-city-overrides.md).

Next: [02-r2-setup.md](02-r2-setup.md) to make the bucket readable by the app,
then [03-publish.md](03-publish.md) to publish.
