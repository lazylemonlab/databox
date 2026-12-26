# 04 - Build and publish with GitHub Actions

> **PARKED (disabled) for now.** Publishing is done manually (see
> [00-runbook.md](00-runbook.md)) until CI is trusted enough to automate it.
> The workflow file is kept as
> `.github/workflows/publish-r2.yml.disabled`; GitHub only runs `*.yml` /
> `*.yaml` files in `.github/workflows/`, so it is inert in this state.
> **To re-enable:** rename it back to `publish-r2.yml` and commit - nothing
> else in this doc changes.

**Goal:** CI runs the same `build -> validate -> upload` you ran locally, and
**you** decide when a run is allowed to actually publish.

Ordered local checklist first: [00-runbook.md](00-runbook.md).
The workflow is `.github/workflows/publish-r2.yml`.

**Labels matter here:** a CI run with `dry_run = true` (the default) is
`READ-ONLY`; a run with `dry_run = false` is a `REMOTE WRITE` - it publishes
exactly like local `upload` (step 6 of the runbook), from a machine you are not
watching.

---

## 1. Add the four secrets

GitHub repo -> **Settings** -> **Secrets and variables** -> **Actions** ->
**New repository secret**:

| secret | value |
|--------|-------|
| `R2_ACCOUNT_ID` | Cloudflare account id |
| `R2_ACCESS_KEY_ID` | token Access Key ID |
| `R2_SECRET_ACCESS_KEY` | token Secret Access Key |
| `R2_BUCKET` | `databox` |

**Check:** all four appear under *Repository secrets*. (You cannot read them
back afterwards - only replace them.)

---

## 2. Decide whether pushes may publish

By default **no**. A push-triggered run downloads the extract, builds,
validates and prints the upload plan, but does not write to R2.

To let pushes publish for real, add a **repository variable** (not a secret):

GitHub repo -> **Settings** -> **Secrets and variables** -> **Actions** ->
**Variables** -> **New repository variable**

| name | value |
|------|-------|
| `PUBLISH_ENABLED` | `true` |

Delete the variable (or set it to anything else) to go back to dry-run pushes.
That is your big red switch.

---

## 3. Run it manually (recommended first)

**Actions** -> **Publish dataset to Cloudflare R2** -> **Run workflow**:

| input | default | meaning |
|-------|---------|---------|
| `dry_run` | **true** | compute the plan only; nothing is written to R2 |
| `version` | *(blank)* | `vYYYY-MM` (UTC) |
| `city` | *(blank)* | build one bucket, e.g. `pune` (smoke test) |
| `pbf_url` | Geofabrik all-India | source extract URL |

First run: leave everything at defaults. It takes roughly 3-5 minutes
(download ~1.7 GB, build ~90 s, validate ~10 s) and publishes nothing.

**Check the run log, step by step:**

```text
Unit tests ...              pass 33, fail 0
Download source extract     1.7G data/source.osm.pbf
Build shards                done: 112,047 records ... in 13,257 objects
Validate shards             PASS - 1,459,751 checks passed
Sync to Cloudflare R2       DRY RUN: computing the upload plan only
                            N object(s) to upload ..., manifest will be updated
```

When you want a real publish, run it again with `dry_run = false` and
`city` empty.

> `city` + `dry_run = false` is refused on purpose (a partial build would
> replace the whole dataset). Use `dry_run = true` for smoke tests.

---

## 4. What triggers the workflow

| trigger | condition | publishes? |
|---------|-----------|-----------|
| `push` to `develop` | `config/**`, `pipeline/**`, `package.json` or the workflow changed | only when `PUBLISH_ENABLED == 'true'`, else dry run |
| manual `workflow_dispatch` | always available | only when you set `dry_run = false` |

Editing anything under `config/` (`cities.json`, `extract.json`,
`overrides.json`, `cities/<id>.json`) is therefore enough to kick off a rebuild.

---

## 5. After a run

- The run summary keeps `manifest.json`, `build-report.json` and
  `cities.json` as a downloadable **artifact** for 7 days
  (Actions -> the run -> Artifacts). Handy for checking counts without
  downloading the extract again.
- To confirm the publish landed, run locally:

```powershell
node pipeline/index.js doctor --r2 --url $env:DATABOX_PUBLIC_URL
```

---

## 6. Costs and timings (real numbers)

| step | all-India | Delhi smoke test |
|------|-----------|------------------|
| download | 1.7 GB, 1-3 min | 36 MB, seconds |
| build | 82 s | 2 s |
| validate | 10 s | 0.5 s |
| upload (first time) | 13,257 PUTs, a few minutes | 510 PUTs, seconds |

A GitHub-hosted runner has enough RAM and disk for this (peak usage is well
under 2 GB).

---

## 7. Where you can stop

- after step 1: CI can run, but never publishes
- after step 3: you have seen a green dry run
- after step 4: you control whether pushes publish

Problems? See [05-troubleshooting.md](05-troubleshooting.md).
