# 03 - Publishing in detail

Read [00-runbook.md](00-runbook.md) first for the ordered list. This page is the
"how it works and what can go wrong" reference for `upload`.

`upload` is the **only** command in this repo that changes what the app can
download (`REMOTE WRITE`). Everything else is local or read-only.

---

## 1. What is in `dist/` and what `upload` actually touches

`dist/` after a couple of builds can hold more than one version folder:

| item | who wrote it | uploaded? |
|------|--------------|-----------|
| `manifest.json` | the **last** build | **yes**, last, to the bucket root |
| `build-report.json` | the last build (debug stats) | **no, never** |
| `v2026-12/` | a build with `--version v2026-12` | **only if the manifest names it** |
| `v-delhi/`, `v-india/`, ... | other builds you ran earlier | **no** - ignored |

Two rules to remember:

1. **`manifest.json` is the pointer.** `upload` reads only that file to decide
   what to send. Every entry in `manifest.objects[]` already contains the
   version prefix, e.g. `v2026-12/pune/wa.json`.
2. **Other version folders are ignored, never uploaded, never deleted.** They
   are your rollback material.

Inside any version folder the layout is always the same:

```text
<version>/cities.json                      gzipped array of buckets
<version>/<bucket>/<key2>.json             gzipped array of records
<version>/<bucket>/<key2>/<key3>.json      only if that shard exceeded 60 KB gz
```

---

## 2. What `upload` does, in order

1. Reads `dist/manifest.json`. Missing -> error, nothing happens.
2. Refuses a **partial** build (`manifest.partial === true`, i.e. built with
   `--city`) unless `--allow-partial`.
3. Creates the R2 client from `.env` and **GETs** the remote `manifest.json`
   (the diff base).
4. For each object in the manifest: skips it if the remote manifest already has
   the same `sha256` (unless `--force`).
5. Re-reads every file from disk and checks its `sha256` before sending, so an
   edited `dist/` cannot be published.
6. **PUTs** the shards with `Content-Type: application/json; charset=utf-8` and
   `Content-Encoding: gzip`. The bytes go up exactly as they are on disk; the
   header is what makes the app receive plain JSON.
7. **PUTs `manifest.json` LAST**, and only if it differs from the remote one.
8. With `--prune` only: deletes remote objects that the remote manifest listed
   but the new manifest does not.

**What it never does:** look at other version folders, upload
`build-report.json`, delete anything locally, or delete anything remotely
without `--prune`.

---

## 3. `--dry-run` tells you what would be sent, not what changed

`--dry-run` never contacts R2 (it does not even need credentials), so it has no
idea what is already published. It always reports **every** object as
"to upload":

```text
dry run - nothing will be written to R2
13257 object(s) to upload (3.8 MB), 0 unchanged, manifest will be updated
would PUT v2026-12/agra/ad.json (123 bytes)
...  (one line per object - ~13,000 lines for all-India)
would PUT manifest.json (... bytes)
dry run complete - 13257 object(s) + manifest would be uploaded
```

To see only the summary:

```powershell
node pipeline/index.js upload --dry-run | Select-String 'to upload|dry run complete|PARTIAL'
```

Consequences to keep in mind:

- `0 unchanged` on a dry run does **not** mean nothing is published yet.
- A dry run **does not prove your write credentials work.** Use
  `node pipeline/index.js doctor --r2` for read access; write access is only
  proven by a real upload.
- A dry run of a `--city` build only *warns* (`PARTIAL ...`); a real upload of
  the same tree is refused.

---

## 4. If you interrupt it

| when you press Ctrl+C | what state you are in |
|-----------------------|------------------------|
| during the PUTs | some shards uploaded, **manifest not written** -> the published dataset is still the old one |
| after `published manifest.json` | the publish is complete; the remaining line is just the summary |

Interrupting is **safe but wasteful**: progress is only recorded in the
manifest, which is written at the end, so the next run starts from zero and
re-sends everything (objects are overwritten with identical bytes).

---

## 5. Flags

| flag | label | effect |
|------|-------|--------|
| *(none)* | REMOTE WRITE | publish: shards, then `cities.json`, then `manifest.json` |
| `--dry-run` | READ-ONLY | print the plan, no network |
| `--prune` | **REMOTE DELETE** | delete remote objects not in the new manifest - see the warning below |
| `--force` | REMOTE WRITE | re-upload every object even when the hash matches (slow) |
| `--allow-partial` | REMOTE WRITE | publish a `--city` build (replaces the whole dataset with one bucket) |
| `--concurrency 8` | - | parallel PUTs; lower it if you see 429/503 |
| `--verbose` | - | log every object |
| `--dist <dir>` | - | publish a different tree (used for rollback) |

### Warning: `--prune`

`--prune` deletes every remote object that the *previous* manifest listed and
the new one does not. If you switch from `v2026-12` to `v2026-13`, that is
**every object of `v2026-12`** - apps pinned to the old version break, and there
is no undo. Leave `--prune` off while you want rollback ability.

---

## 6. Verify, roll back, re-publish

**Verify:**

```powershell
node pipeline/index.js doctor --url $env:DATABOX_PUBLIC_URL
curl.exe --compressed "$env:DATABOX_PUBLIC_URL/v2026-12/pune/wa.json"
```

**Keep a rollback copy** before replacing a published version:

```powershell
Copy-Item dist dist-backup-v2026-12 -Recurse
```

**Roll back** (objects already match, so only `manifest.json` is rewritten):

```powershell
node pipeline/index.js upload --dist dist-backup-v2026-12
```

**Re-publish the same version** after changing any config file
(`config/cities.json`, `config/extract.json`, `config/overrides.json` or
`config/cities/<id>.json`): rebuild (same `--version`), `validate`, then
`upload` - only the shards whose `sha256` changed are sent.

**A new version:**

```powershell
node pipeline/index.js build --pbf data\india-latest.osm.pbf --version v2027-01
node pipeline/index.js validate
node pipeline/index.js upload
```
