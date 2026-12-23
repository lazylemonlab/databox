# tools — generic geo pipeline (one script per step, every city)

Five commands. The city is always an **argument** (`tools/cities.json` is the
registry); no city-specific script files exist. Only `overrides/<slug>.mjs` is
per-city, and it is optional.

```bash
node tools/fetch-city.mjs pune            # Overpass -> _incoming/pune.areas.json (+ squares, with lat/lon)
node tools/transform-city.mjs pune        # raw + overrides -> _incoming/pune.transformed.json  (REVIEW)
node tools/inspect-city.mjs pune --list   # reviewer: counts, duplicate ids/names, missing points (--strict fails on any)
node tools/promote-city.mjs pune          # write geo/countries/<CC>/cities/<slug>.places.json + manifest (--dry-run)
node tools/promote-places.mjs [--city pune] [--signals <file>] [--dry-run] [--osm]
```

Flow: **fetch → transform → inspect → promote**. `_incoming/` is scratch
(gitignored); `geo/` is written by `promote-city.mjs` (pipeline output) and
`promote-places.mjs` (user-contributed places).

## One file per city

`geo/countries/<CC>/cities/<slug>.places.json` — the **Places Dataset**
(`{ id, name, lat, lon, source }`) — is the only published file for a city, and
the manifest row carries `placesFile` + `placeCount`.

A place needs a **point** (a listing requires `lat`/`lon`), so an entry without
coordinates cannot be a place: a `manual` override entry must carry `lat`/`lon`
or it is skipped and reported. The old flat `areas[]` file (`<slug>.json`) is
retired — nothing reads it.

## Layout

```
tools/
  cities.json           registry: one row per city (slug, state, country, bbox)
  place-signals.json    ONE committed signals file for every city (rows carry `city`); empty `[]` when nothing is pending
  fetch-city.mjs        Overpass fetch (mirrors, --help for manual URLs, --reuse to skip network)
  transform-city.mjs    filter + fold + merge + squares + manual -> places (flat, no children)
  inspect-city.mjs      validate transformed output before promoting
  promote-city.mjs      copy to geo/countries/<CC>/cities/<slug>.places.json + manifest
  promote-places.mjs    route each signal row to its city and fold it into that city's places file (gate D9, idempotent)
  lib/
    city.mjs            registry lookup + every path (single source of truth)
    names.mjs           normKey (dup detection) / foldKey (merge) / titleCase / placeSlug (place id)
    places.mjs          stable place ids (never renumber) + the published places document
    manifest.mjs        manifest row upsert (placeCount / updatedAt)
    geo-rules.mjs       shared defaults: keepKinds, dropPatterns, foldRules, FETCH_RULES
  overrides/<slug>.mjs  city-specific exceptions only (canonical / keepVillages / drop / manual / promote)
```

## Adding a city

1. Append a row to `tools/cities.json` (`slug` = lowercase file name, `bbox` = `S,W,N,E`).
2. `node tools/fetch-city.mjs <slug>` → review raw → `node tools/transform-city.mjs <slug>`.
3. If names look wrong, add `tools/overrides/<slug>.mjs` (copy `pune.mjs`) — decisions
   there survive every future re-run. Then `inspect` → `promote`.

A city with no OSM pull yet can still be seeded by hand: add its places straight
into `geo/countries/<CC>/cities/<slug>.places.json` (ids = name slugs, see
`geo/README.md`) and bump the manifest row. A later OSM run keeps the ids.

## Override contract (per city, all keys optional)

| Key            | Meaning                                                                    |
| -------------- | -------------------------------------------------------------------------- |
| `canonical`    | `{ foldedKey: "Display Name" }` — forces the spelling you want             |
| `keepVillages` | names to keep instead of dropping (absorbed fringe); matched by folded key |
| `drop`         | names that are not standalone places (e.g. a township inside a bigger area) |
| `manual`       | `[{ name, lat, lon }]` — places with no OSM source (chowks etc.), appended flat. Needs both coordinates. |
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
purpose (D13) and **city-agnostic**: there is one signals file for every city —
`tools/place-signals.json` (committed, empty `[]` when nothing is pending) — and
each row carries its `city`, so the script routes it to the right places file.

1. Export the aggregate from **PROD** (read-only `SELECT`, Supabase SQL editor):

   ```sql
   SELECT min(city)                    AS city,
          lower(btrim(place))          AS key,
          min(place)                   AS sample_place,
          round(avg(lat)::numeric, 6)  AS lat,
          round(avg(lon)::numeric, 6)  AS lon,
          count(*)                     AS listings,
          count(DISTINCT user_id)      AS users
   FROM public.listings
   WHERE place_id IS NULL
     AND status = 'active'
     AND expires_at > now()
   GROUP BY lower(btrim(city)), lower(btrim(place))
   ORDER BY city, listings DESC;
   ```

2. In the result grid use **Copy → Copy as JSON**, and paste it over
   `tools/place-signals.json` (replace the whole content), or just append rows
   to it. Nothing else to save — no per-city files.
3. Dry run: `node tools/promote-places.mjs --dry-run` (`--city pune` to limit to
   one city, `--signals <file>` to read a different file).
4. Real run (drop `--dry-run`). Per city, gate (D9): `users >= 2` OR the name is
   in `overrides/<slug>.mjs` → `promote: [...]` OR `--osm` confirms an exact OSM
   name in the city bbox. Everything else is **held** (printed, not written).
   A row whose `city` is not in `tools/cities.json` is reported, not guessed.
5. Review the diff, commit `geo/`, push — the CDN is live in minutes.

**Re-running is always safe.** A name or id already in the dataset is skipped, so
the same file can be run again (or left in place while you append to it) and
never adds a place twice. A promoted place is written with `source: "user"`; a
later OSM re-run (`promote-city.mjs`) carries those entries over instead of
dropping them.

`tools/place-signals.json` is committed, so keep it to the aggregate above — no
user ids, rents or descriptions.
