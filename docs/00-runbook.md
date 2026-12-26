# 00 - Runbook: what to run, in what order

The one page to follow. Every step says how long it takes, what it touches,
and whether it can be undone.

## Risk labels used in every doc

| label | meaning |
|-------|---------|
| `READ-ONLY` | changes nothing; run it as often as you like |
| `LOCAL` | writes only inside `dist/` on your machine; fixed by rebuilding |
| `NETWORK READ` | reads from R2; never writes |
| `REMOTE WRITE` | **changes what the app downloads** |

## The whole journey

| # | command | label | time | safe to Ctrl+C? |
|---|---------|-------|------|-----------------|
| 0 | `node pipeline/index.js doctor` | READ-ONLY | instant | yes |
| 1 | `node pipeline/index.js build --pbf data\india-latest.osm.pbf` | LOCAL | ~90 s | yes, just re-run |
| 2 | `node pipeline/index.js validate` | READ-ONLY | ~10 s | yes |
| 3 | `node pipeline/index.js inspect ...` | READ-ONLY | instant | yes |
| 4 | `node pipeline/index.js doctor --r2` | NETWORK READ | ~2 s | yes |
| 5 | `node pipeline/index.js upload --dry-run` | READ-ONLY | ~5 s | yes |
| 6 | `node pipeline/index.js upload` | **REMOTE WRITE** | 3-6 min | consistent, but progress is lost |
| 7 | `node pipeline/index.js doctor --url $env:DATABOX_PUBLIC_URL` | NETWORK READ | ~2 s | yes |

Steps 0-5 are free to repeat. **Only step 6 changes the outside world.**

---

## Step 0 - where am I

```powershell
node pipeline/index.js doctor
```

Expect `PASS` for node / config / source pbf and `WARN` for dist /
r2 credentials / public url on a clean machine.

---

## Step 1 - build  `LOCAL`, ~90 s

```powershell
node pipeline/index.js build --pbf data\india-latest.osm.pbf
```

- Writes `dist\vYYYY-MM\` (115 buckets) and `dist\manifest.json`.
- The default version is the current month, `v2026-12`. **It becomes a folder
  name and a URL segment.**
- **Re-running with the same version deletes and rewrites that one folder.**
  Other version folders are left alone.
- Ctrl+C mid-build is safe: nothing is published, a re-run starts over.

**Check:** the last lines say `done: 404,929 records ...` and `manifest: ...`.

---

## Step 2 - validate  `READ-ONLY`, ~10 s

```powershell
node pipeline/index.js validate
echo $LASTEXITCODE
```

Expect `PASS - 4,738,921 checks passed` and exit code `0`.
Anything else: stop here, see [05-troubleshooting.md](05-troubleshooting.md).

---

## Step 3 - look at the data before publishing anything  `READ-ONLY`

This is the step where you decide whether the dataset is good enough **and**
whether the bucket names are the ones you want.

```powershell
node pipeline/index.js inspect
node pipeline/index.js inspect --city pune --grep wakad --limit 10
node pipeline/index.js inspect --city pune --shard wa
node pipeline/index.js inspect --city kl-rest --limit 10
```

Worth checking, in this order:

1. **Totals** - 404,929 records (316,245 areas + 88,684 places) across 115 buckets.
2. **Counts per bucket** - the `inspect` table. Small buckets are normal
   (`moradabad` has 1 record); empty buckets are not listed at all.
3. **Sample names** in 2-3 buckets you know well (Pune, Mumbai, Delhi). Do they
   look like real localities? Is anything obviously junk?
4. **Bucket ids** - see the decision table below.

### Decisions that are free now and expensive later

| decision | where | cost before step 6 | cost after step 6 |
|----------|-------|--------------------|-------------------|
| bucket ids (`mh-rest` vs `maharashtra-rest`) | `config/cities.json` | edit + rebuild (90 s) | app migration, old shards stay on R2 |
| bucket bboxes, adding/removing a city | `config/cities.json` | edit + rebuild | new shards, app must re-download |
| which OSM tags become records | `config/extract.json` | edit + rebuild | record counts change |
| common spellings and merges | `config/overrides.json` | edit + rebuild | record names change |
| city display name, city spellings, manual areas/places | `config/cities/<id>.json` | edit + rebuild | names / records change |
| version name | `--version` | pick any name | n/a |

Changing config = re-run step 1 and step 2. Nothing is published yet, so the
whole cycle costs 90 seconds and nothing else.

Naming reference (why the folders are called what they are):
[06-extraction-rules.md](06-extraction-rules.md) sections 2 and 6.

---

## Step 4 - prove the credentials  `NETWORK READ`

```powershell
node pipeline/index.js doctor --r2
```

Expect `PASS  r2 remote - bucket "databox" reachable, no manifest.json published yet`.

This proves **read** access only. Write access is proven by step 6.

---

## Step 5 - the upload plan  `READ-ONLY`, no network

```powershell
node pipeline/index.js upload --dry-run
```

Two things to know before you run it:

- It prints **one line per object (~13,000 lines)**. To see just the summary:

  ```powershell
  node pipeline/index.js upload --dry-run | Select-String 'to upload|dry run complete|PARTIAL'
  ```

- It does **not** contact R2, so it cannot know what is already published: it
  always lists every object. Read the number as "everything that would be
  sent", not "what changed".

**Check:** `13257 object(s) to upload (3.8 MB), 0 unchanged, manifest will be updated`.

---

## Step 6 - upload  `REMOTE WRITE`, 3-6 min

```powershell
node pipeline/index.js upload
```

**This is the only command that changes what the app can download.**

Order of operations: every shard, then `cities.json`, then **`manifest.json`
last**. Until that last line, the published dataset is unchanged.

- **Safe to Ctrl+C?** Yes for correctness - the old manifest is still in place -
  but you lose the progress: the next run starts from zero, because progress is
  only recorded in the manifest that was never written.
- **Nothing is deleted** by this command. Old version folders stay on R2.
- **Check:** `published manifest.json -> version v2026-12` and then
  `done - 13257 object(s) uploaded, 0 skipped, 0 pruned`.

---

## Step 7 - verify from the outside  `NETWORK READ`

```powershell
node pipeline/index.js doctor --url $env:DATABOX_PUBLIC_URL
curl.exe --compressed "$env:DATABOX_PUBLIC_URL/v2026-12/pune/wa.json"
```

Expect `PASS  public url - .../manifest.json -> 200` and a JSON array.

---

## After the first publish

The app needs two things: the base URL, and which dataset version to read.
See "Resolving a shard" in the [README](../README.md) - today the version comes
either from `<base>/manifest.json` or from a version pinned in app config.

---

## Undo / recover

| I want to... | do this | effect |
|--------------|---------|--------|
| undo a local build | rebuild, or `Remove-Item dist -Recurse -Force` | local only |
| recover from an interrupted upload | re-run `upload` | re-sends everything |
| roll back a published version | keep the old `dist` folder, then `upload --dist <old>` | rewrites `manifest.json` to the old version |
| delete remote files | `upload --prune` | **permanent**, removes objects the new manifest does not list |

## Never run by accident

| command | why |
|---------|-----|
| `upload` without `--dry-run` | publishes to R2 immediately |
| `upload --prune` | deletes remote objects of previously published versions |
| `upload --allow-partial` | publishes a single bucket as the whole dataset |
| `upload --force` | re-sends all 13k objects, slow |
| `Remove-Item dist -Recurse -Force` | throws away the builds you may want for rollback |
