# geo — generic location tree (shared by all apps)

One hierarchy, infinite depth, sharded so each UI step fetches only its level.
One published file per city — its **Places Dataset**.

```
geo/
  README.md                # this file — shape + rules
  index.json               # countries: [{ code, file, updatedAt }]
  countries/
    IN.json                # SKELETON: states -> city names only (~2.7 KB)
    IN/
      index.json           # manifest: [{ city, state, placesFile, placeCount, updatedAt }]
      cities/
        pune.places.json   # Places Dataset: the searchable list (fetched lazily)
        bengaluru.places.json
```

## Fetch rule: never download a level below the one you're showing

| UI step | Fetch | Size |
|---|---|---|
| Country list | `geo/index.json` | ~100 B, cache 30d |
| City/state dropdown | `countries/IN.json` (names only) | ~2.7 KB, cache 30d |
| Place suggestions (after city picked) | `countries/IN/cities/<city>.places.json` | ~2–20 KB per city, cache 7d |

Roomingo posting session: ~100 B + 2.7 KB + one city file ≈ **5–25 KB** — not 100 KB.
Cities with no places file have no search (empty state → create falls back to Photon).

## Places Dataset — `cities/<city>.places.json`

The only file per city. One entry per place, built offline from OSM (plus
promoted user signals) — apps search it locally, no geocoder at run time.

```jsonc
{
  "schema": 1,
  "country": { "code": "IN", "name": "India" },
  "city": "Pune",
  "state": "Maharashtra",
  "updatedAt": "2026-12-23",
  "placeCount": 2,
  "places": [
    { "id": "baner",             "name": "Baner",             "lat": 18.559,  "lon": 73.7773, "source": "osm"  },
    { "id": "amanora-park-town", "name": "Amanora Park Town", "lat": 18.5015, "lon": 73.9278, "source": "user" }
  ]
}
```

- `id` = slug of the name: lower, non-alphanumeric runs → `-`, trimmed
  (`Hinjewadi Phase 1` → `hinjewadi-phase-1`). **Stable and unique per city** —
  it is what `listings.place_id` stores, so a published id is never renumbered.
- **Name collision** (two distinct places with the same name): the later one
  gets the next free suffix (`-2`, `-3`…), handed out in sorted `(name, lat,
  lon)` order. Existing ids stay put.
- `lat` / `lon` are always numbers — a listing requires a point, so a place
  without one cannot exist here (a `manual` override entry needs coordinates).
- `name` = canonical display string (trimmed, not lowercased).
- `source` = `osm` (pipeline) | `user` (promotion). Audit only.
- One entry per place → search cannot return duplicates.
- `IN.json`: `states[] -> cities[{ name }]`. State/city are just *levels* — a
  state-first app reads level 1, Roomingo reads city then lazy-loads places.
- Additive only: add entries/files, never restructure levels (would break pinned
  CDN consumers). Display names only — rename = fix `name` in place; git history
  is the audit trail. Stored listing rows keep the plain string.
- The old flat `areas[]` file (`<city>.json`) is **retired**: no app or tool
  reads it. Its content lives on as places (every entry had coordinates; the two
  coordinate-less manual chowks were never usable and stay in
  `tools/overrides/pune.mjs`).

## `schema` field (not a version folder)

`{ "schema": 1 }` = "this file follows the node-shape contract". Git commits are
the versions; jsDelivr `@<commit>` pins exact ones. Old apps ignore unknown keys
and keep working.

## Editing (GitHub web UI, no app release)

1. Place change: edit `IN/cities/<city>.places.json`, bump its `updatedAt` + the
   matching manifest row (`placeCount` must equal `places.length`). New entries
   need an `id` (name slug) that is not already used in that city.
2. New city: add `{ "name" }` to `IN.json` skeleton (+ its places file once known).
3. Bump `IN.json` `updatedAt` + `index.json` row for the country.
4. Live in minutes via `https://cdn.jsdelivr.net/gh/lazylemonlab/databox@main/geo/...`
5. Apps bundle skeleton + top city files as fallback; fetch fail → bundled copy.
   Pages must never break offline.

## Sources

- Cities/states: `dr5hn/countries-states-cities-database` snapshot (roomingo-web
  `scripts/sync-locations.mjs` regenerates the city list).
- Places: OSM Overpass via `tools/fetch-city.mjs` + curated overrides, and over
  time promoted user listings (`listings.place_id IS NULL` signals, see
  `tools/README.md`).
