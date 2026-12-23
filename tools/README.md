# tools — generic geo pipeline (one script per step, every city)

Six commands. The city is always an **argument** (`tools/cities.json` is the
registry); no city-specific script files exist. Only `overrides/<slug>.mjs` is
per-city, and it is optional. `geocode-areas.mjs` fills coordinates for
hand-curated city files that never went through Overpass.

```bash
node tools/fetch-city.mjs pune            # Overpass -> _incoming/pune.areas.json (+ squares, with lat/lon)
node tools/transform-city.mjs pune        # raw + overrides -> _incoming/pune.transformed.json  (REVIEW)
node tools/transform-city.mjs pune --from-geo   # curated city (no raw pull): re-emit areas + derive places
node tools/inspect-city.mjs pune --list   # reviewer: counts, duplicates, ids, flat check, missing coords (--strict fails on any)
node tools/promote-city.mjs pune          # write geo/ (areas + places) + bump manifests   (--dry-run to preview)
node tools/geocode-areas.mjs ahmedabad    # curated file only: Overpass name lookup + Nominatim fallback -> lat/lon
node tools/promote-places.mjs pune --signals _incoming/pune.place-signals.json [--dry-run] [--osm]
```

Flow: **fetch → transform → inspect → promote**. `_incoming/` is scratch
(gitignored); `geo/` is written by `promote-city.mjs` (pipeline output),
`promote-places.mjs` (user-contributed places) and `geocode-areas.mjs`
(coordinates for hand-curated city files).

## Two files per city

| File | What |
| --- | --- |
| `geo/countries/<CC>/cities/<slug>.json` | legacy flat `areas[]` (`{ name, lat, lon }`) — still published, read by the old clients |
| `geo/countries/<CC>/cities/<slug>.places.json` | **Places Dataset** — `{ id, name, lat, lon, source }`, the searchable list |

`transform` produces both (`areas` + `places`); `promote-city` writes both and
puts `areaCount` + `placeCount` in the manifest. A place is an area **with a
point** — a listing now requires `lat`/`lon`, so a coordinate-less manual entry
stays in `areas` only.

## Layout

```
tools/
  cities.json           registry: one row per city (slug, state, country, bbox)
  fetch-city.mjs        Overpass fetch (mirrors, --help for manual URLs, --reuse to skip network)
  transform-city.mjs    filter + fold + merge + squares + manual -> flat areas + places (no children)
  inspect-city.mjs      validate transformed output before promoting
  promote-city.mjs      copy to geo/countries/<CC>/cities/<slug>.json + <slug>.places.json + manifests
  promote-places.mjs    fold production listing signals into <slug>.places.json (gate D9, idempotent)
  geocode-areas.mjs     fill lat/lon on a hand-curated city file (Overpass, Nominatim fallback)
  lib/
    city.mjs            registry lookup + every path (single source of truth)
    names.mjs           normKey (dup detection) / foldKey (merge) / titleCase / placeSlug (place id)
    places.mjs          stable place ids (never renumber) + the published places document
    manifest.mjs        manifest row upsert (areaCount / placeCount / updatedAt)
    geo-rules.mjs       shared defaults: keepKinds, dropPatterns, foldRules, FETCH_RULES
  overrides/<slug>.mjs  city-specific exceptions only (canonical / keepVillages / drop / manual / promote)
```

## Adding a city

1. Append a row to `tools/cities.json` (`slug` = lowercase file name, `bbox` = `S,W,N,E`).
2. `node tools/fetch-city.mjs <slug>` → review raw → `node tools/transform-city.mjs <slug>`.
3. If names look wrong, add `tools/overrides/<slug>.mjs` (copy `pune.mjs`) — decisions
   there survive every future re-run. Then `inspect` → `promote`.

A city whose published file is a hand-curated seed (no raw OSM pull in `_incoming/`)
skips fetch and runs `transform-city.mjs <slug> --from-geo`: the published areas
are re-emitted untouched and `places` is derived from them.

## Override contract (per city, all keys optional)

| Key            | Meaning                                                                    |
| -------------- | -------------------------------------------------------------------------- |
| `canonical`    | `{ foldedKey: "Display Name" }` — forces the spelling you want             |
| `keepVillages` | names to keep instead of dropping (absorbed fringe); matched by folded key |
| `drop`         | names that are not standalone areas (e.g. a township inside a bigger area) |
| `manual`       | `[{ name, lat?, lon? }]` — areas with no OSM source (chowks etc.), appended flat |
| `promote`      | names allowlisted for the promotion gate (users = 1 still promotes), matched by normalized name |

**Area is the last level.** Output is always flat `{ name, lat, lon }` — no `children`,
no `nest`. If you ever need micro-level nesting, add it deliberately as a schema
change (see `geo/README.md`), not via an override.

## Re-running later (safe by design)

`fetch` overwrites only `_incoming/<slug>.areas.json`. Overrides are untouched,
so re-running `transform` keeps every prior decision; only genuinely new names
appear as new. Place ids are carried over from the published file, so a re-run
never renumbers a place. Nothing in `geo/` changes until you promote.

## Promoting user-contributed places (runbook)

Search is dataset-only, so a place a user typed that is not in the dataset
(`listings.place_id IS NULL`) is a signal, not a failure. The loop is manual on
purpose (D13):

1. Export the aggregate from **PROD** (read-only `SELECT`, Supabase SQL editor):

   ```sql
   SELECT lower(btrim(place))          AS key,
          min(place)                   AS sample_place,
          round(avg(lat)::numeric, 6)  AS lat,
          round(avg(lon)::numeric, 6)  AS lon,
          count(*)                     AS listings,
          count(DISTINCT user_id)      AS users
   FROM public.listings
   WHERE place_id IS NULL
     AND status = 'active'
     AND expires_at > now()
   GROUP BY 1
   ORDER BY listings DESC;
   ```

2. Save the result as `_incoming/<slug>.place-signals.json` (scratch, gitignored).
3. Dry run: `node tools/promote-places.mjs pune --signals _incoming/pune.place-signals.json --dry-run`
4. Real run (drop `--dry-run`). Gate (D9): `users >= 2` OR the name is in
   `overrides/<slug>.mjs` → `promote: [...]` OR `--osm` confirms an exact OSM
   name in the city bbox. Everything else is **held** (printed, not written).
5. Review the diff, commit `geo/`, push — the CDN is live in minutes.

A place promoted this way is written with `source: "user"`; a later OSM re-run
(`promote-city.mjs`) carries those entries over instead of dropping them.
