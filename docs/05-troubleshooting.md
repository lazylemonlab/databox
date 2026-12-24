# 05 - Troubleshooting: what to check, and what it means

Ordered walkthrough first: [00-runbook.md](00-runbook.md).
Three commands answer almost everything, and none of them change anything:

```powershell
node pipeline/index.js doctor --r2          # environment, build, R2, public URL
node pipeline/index.js validate --verbose   # is this build internally consistent?
node pipeline/index.js inspect --city pune --grep wakad   # what is actually inside?
```

Rule of thumb: **build problems** show up in `build` output, **data problems**
in `validate`, **publishing problems** in `doctor --r2`.

---

## Quick table

| symptom | first check | likely cause |
|---------|-------------|--------------|
| `Source PBF not found` | `doctor` -> `source pbf` | file is not in `data/`, or path is wrong |
| build finishes with 0 records | `doctor` -> `source pbf` | wrong extract (not India), or `--city` does not cover it |
| `Unknown --city "x"` | `config/cities.json` | bucket id typo |
| validate FAIL: `sha256 matches manifest` | rebuild | a file in `dist/` was edited or truncated |
| validate FAIL: `no unlisted files` | `validate --verbose` | stray file in `dist/<version>/` (rebuild cleans it) |
| `Refusing to publish a partial build` | `inspect` shows `PARTIAL` | you built with `--city`; rebuild without it |
| upload: `R2 GET ... 403` | token scope in Cloudflare | token is not *Object Read & Write* on this bucket |
| upload: `R2 PUT ... 404` | `R2_BUCKET` in `.env` | bucket name typo |
| upload: `SignatureDoesNotMatch` | `.env` + system clock | wrong secret, or clock skew |
| public URL 404 | `doctor --url <base>` | public access not enabled, or nothing uploaded yet |
| manifest is 200, shard is 404 | re-run `upload` | manifest uploaded without its shards |
| `R2: missing R2_ACCOUNT_ID` | does `.env` exist? | `Copy-Item .env.example .env` and fill it in |
| `npm test` fails | - | the code is not what you think; do not build or publish |
| dry run always says "everything to upload" | - | expected: dry run never contacts R2 (see below) |
| I interrupted an upload | re-run `upload` | safe, but it starts from zero |
| several version folders in `dist\` | `node pipeline/index.js doctor` | one per build; only the manifest's is uploaded |
| manifest names a version I did not want | `node pipeline/index.js inspect` | rebuild with the version you want |

---

## Build

### `Source PBF not found`

```
Source PBF not found: D:\...\data\india-latest.osm.pbf
```

**Check:**

```powershell
Get-ChildItem data\*.osm.pbf
```

**Fix:** download the extract ([01-local-build.md](01-local-build.md)) or pass
`--pbf <path>` explicitly.

### Build succeeds but finds 0 records

```
extracted 0 candidate features
assembled 0 records across 0 bucket(s)
```

**Check 1:** is the extract actually India?

```powershell
node pipeline/index.js doctor --pbf data\yourfile.osm.pbf
```

**Check 2:** did you filter to a bucket the extract does not cover?

```powershell
node pipeline/index.js build --pbf data\NewDelhi.osm.pbf --city pune   # 0 records, expected
node pipeline/index.js build --pbf data\NewDelhi.osm.pbf --city delhi  # ~5k records
```

The extract must overlap the bucket's bbox in `config/cities.json`.

### `Unknown --city "xyz"`

The message lists every valid id. Valid ids are the `id` fields in
`config/cities.json` (e.g. `pune`, `delhi`, `mh-rest`).

---

## Validate

A failing validate means **do not publish**. `--verbose` prints every check;
the summary groups failures by check name.

| failing check | meaning | fix |
|---------------|---------|-----|
| `sha256 matches manifest` | a shard was modified after the build | rebuild |
| `byte size matches manifest` | same | rebuild |
| `no unlisted files in version dir` | extra file in `dist/<version>/` | rebuild (it replaces the folder) |
| `parent area exists in the dataset` | a place points at an area that is not there | rebuild; if it repeats, it is a bug - capture the name |
| `no same-name duplicates within 150 m` | dedupe missed a pair | rebuild; if it repeats, capture the pair |
| `cities.json ... matches config` | you edited `config/cities.json` after building | rebuild |

---

## Upload / R2

### `Refusing to publish a partial build (city_filter=delhi)`

Your `dist/` came from a `--city` build. Either rebuild without `--city` (full
dataset) or, if you really want a one-bucket dataset published, add
`--allow-partial`. `upload --dry-run` only warns, so a dry run always works.

### `R2 PUT ... failed: 403`

The token cannot write. Cloudflare -> R2 -> **Manage R2 API Tokens** -> your
token needs **Object Read & Write** and the bucket in scope.

### `R2 PUT ... failed: 404`

`R2_BUCKET` does not match a bucket in your account. `doctor` prints the bucket
name it is about to use - compare it with the Cloudflare dashboard.

### `SignatureDoesNotMatch`

- Secret Access Key has a typo, or is wrapped in quotes in `.env`.
- You pasted the *Token* value instead of the *Secret Access Key*.
- Your system clock is more than a few minutes off.

### `R2: missing R2_ACCOUNT_ID` (or another variable)

`doctor` prints exactly which ones are missing. Locally that means `.env` is
missing or empty; in CI it means the secret is not set on the repository.

### Everything uploads every time

`upload` compares against the manifest **published at the bucket root**. If the
remote manifest is missing or unreadable, everything looks new. Check
`doctor --r2` first.

### The dry run says "13257 objects to upload" every time

Expected. `--dry-run` never contacts R2 (it does not even need credentials), so
it cannot know what is already published - it always lists every object. It is
a "what would be sent" plan, not a diff. The real run is the one that skips
unchanged objects (`0 skipped` vs `13257 skipped` in its output).

### I interrupted an upload - is the bucket broken?

No. `manifest.json` is written last, so until it is rewritten the published
dataset is still the previous one. But progress is only recorded in that
manifest, so **re-run `upload` and it will start from zero** (re-sending every
object, overwriting with identical bytes).

### `manifest.json` is several MB

Expected: it has one pretty-printed entry per object (13,257 for all-India). It
is a publisher/tooling file, not an app file - see "Where `version` comes from"
in the [README](../README.md).

### The manifest points at a version I did not mean to publish

Every `build` rewrites `dist\manifest.json` to point at the version it just
wrote. If an old test build is named in it, either rebuild with the version you
want, or check first:

```powershell
node pipeline/index.js doctor          # prints "manifest vXXX: ... records"
node pipeline/index.js inspect         # prints version + PARTIAL flag
```

### I see several folders in `dist\` (`v-delhi`, `v-india`, `v2026-12`)

One per build you ran. Only the one named in `dist\manifest.json` is ever
uploaded; the rest are ignored (and are useful for rollback). To start clean:

```powershell
Remove-Item dist -Recurse -Force
```

### My bucket folders are called `mh-rest`, `ct-rest`, `dl-rest` ...

Those are the state fallback buckets: ISO state code + `-rest` ("everything in
that state that no metro box covers"). Full mapping and how to rename them:
[06-extraction-rules.md](06-extraction-rules.md) section 2.

### Some shard files are `10.json`, `12.json`, `x_.json`

Also expected - the shard key is the first two alphanumerics of the name, so
names starting with digits produce digit files and a 1-character name is padded
with `_`. Examples: [06-extraction-rules.md](06-extraction-rules.md) section 6.

---

## Public read URL

### `public url - ... -> 404`

1. Is public access enabled? R2 -> bucket -> Settings -> Public access ->
   R2.dev subdomain -> Allow. Copy that URL into `DATABOX_PUBLIC_URL`.
2. Has anything been published yet? `doctor --r2` should show a remote manifest.
3. Is the path right? The manifest sits at the **root**:
   `https://pub-xxxx.r2.dev/manifest.json`, not under `/v2026-12/`.

### `manifest.json` loads but a shard 404s

The manifest was published without its shards. Re-run `upload` and check the
last line says `done - N object(s) uploaded`.

### The app gets binary garbage instead of JSON

The files are gzipped. Send `Accept-Encoding: gzip` (React Native `fetch` does
this and decompresses automatically) or gunzip the body yourself.

---

## CI

| symptom | check |
|---------|-------|
| run is green but nothing published | `PUBLISH_ENABLED` variable is not `true` (push), or `dry_run` was left at true (manual) |
| run fails at *Sync to Cloudflare R2* | the four secrets are missing or wrong |
| run fails at *Download source extract* | URL changed or network hiccup - re-run, or pass `pbf_url` |
| run fails at *Validate shards* | same as local validate; read the failing check name in the log |

---

## Recipes worth memorising

```powershell
# what version is published right now?
node pipeline/index.js doctor --r2

# what is in my local build?
node pipeline/index.js inspect

# every record whose name contains "baner"
node pipeline/index.js inspect --city pune --grep baner --limit 50

# what would an upload change?
node pipeline/index.js upload --dry-run

# is one shard readable over HTTPS?
curl.exe --compressed "$env:DATABOX_PUBLIC_URL/v2026-12/pune/wa.json"
```
