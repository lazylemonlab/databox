# 00 - Runbook

The one page to follow. `LOCAL` writes only inside `dist/`; `REMOTE WRITE`
changes what the apps download.

| # | command | time | safe to Ctrl+C? |
|---|---------|------|-----------------|
| 0 | `node pipeline/index.js doctor` | instant | yes |
| 1 | `node pipeline/index.js build --pbf data\india-latest.osm.pbf` | ~4 min | yes, just re-run |
| 2 | `node pipeline/index.js validate` | ~7 s | yes |
| 3 | `node pipeline/index.js inspect --city pune --grep wakad` | instant | yes |
| 4 | `node pipeline/index.js doctor --r2` | ~2 s | yes |
| 5 | `node pipeline/index.js upload --dry-run` | ~5 s | yes |
| 6 | `node pipeline/index.js upload` | ~1 min | safe, but progress is lost |
| 7 | `node pipeline/index.js doctor --url $env:DATABOX_PUBLIC_URL` | ~2 s | yes |

Steps 0-5 change nothing outside `dist/`. **Only step 6 touches R2.**

---

## 1 - build  `LOCAL`

```powershell
node pipeline/index.js build --pbf data\india-latest.osm.pbf
```

- Writes one release `dist\r\<release>\index.json`, the city files `dist\f\`,
  `dist\latest.json`, `dist\report.md` and `dist\build-report.json`.
- Release id defaults to today (`YYYY-MM-DD-N`, UTC); pass `--release <id>` to
  name it yourself. Re-running with a new id keeps the old release folder.
- `--city pune` builds one bucket only (marks the release `partial`; `upload`
  refuses it without `--allow-partial`).
- The build **refuses** a release where a city loses more than 20% of its
  records against the release `latest.json` points at — `--allow-drop` overrides.
- Ctrl+C is safe: nothing is published.

Expect the last lines:

```text
done: 680,476 records (308,129 areas, 372,347 places) in 115 city file(s), 12.7 MB gzipped
latest: ...\dist\latest.json  index: r\2026-12-26-5\index.json
```

`dist\report.md` is the build report: per city records / areas (majors) /
places / sizes / share of places within the coverage radius of a major (3 km
metro, 15 km state — target 90%) and the top 50 major localities.

---

## 2 - validate

```powershell
node pipeline/index.js validate
```

Expect `PASS - 9,551,137 checks passed` and exit code 0. Anything else: stop.

---

## 3 - look at the data

```powershell
node pipeline/index.js inspect
node pipeline/index.js inspect --city pune --grep wakad --limit 10
node pipeline/index.js inspect --city kl-rest --limit 10
```

`inspect` with no flags prints the city table (records, areas, places).
`dist\report.md` has the per-city detail.

---

## 4 - prove the credentials

```powershell
node pipeline/index.js doctor --r2
```

`PASS  r2 remote - release 2026-12-26-5, 115 cities, 680,476 records` (or
`no latest.json published yet` on a fresh bucket). Read-only; write access is
proven by step 6.

---

## 5 - the upload plan

```powershell
node pipeline/index.js upload --dry-run
```

It compares against the published index, so it shows what would really change:

```text
2/115 city file(s) to upload (1.2 MB), index will be updated, latest will be updated
```

---

## 6 - upload  `REMOTE WRITE`

```powershell
node pipeline/index.js upload
```

Order: new city files, then `r\<release>\index.json`, then **`latest.json`
last**. Until that last PUT the published release is unchanged. Nothing is
deleted: old `r\<release>\` folders and the old `v2026-12\` shards stay on R2.

Expect `published latest.json -> release 2026-12-26-5` and
`done - N city file(s) uploaded`.

---

## 7 - verify from outside

```powershell
node pipeline/index.js doctor --url $env:DATABOX_PUBLIC_URL
curl.exe --compressed "$env:DATABOX_PUBLIC_URL/latest.json"
```

---

## Undo / recover

| I want to... | do this |
|--------------|---------|
| undo a local build | rebuild, or `Remove-Item dist -Recurse -Force` |
| recover from an interrupted upload | re-run `upload` (only missing files go up) |
| roll back a published release | `node pipeline/index.js upload --dist <old dist>` |
| re-send everything | `upload --force` |

## Never run by accident

| command | why |
|---------|-----|
| `upload` without `--dry-run` | publishes to R2 immediately |
| `upload --allow-partial` | publishes a single-city build as the whole dataset |
| `upload --force` | re-sends every city file |
| `build --allow-drop` | publishes a release where a city lost >20% of its records |
