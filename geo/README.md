# geo — generic location tree (shared by all apps)

One hierarchy, infinite depth, sharded so each UI step fetches only its level.
`name` + optional `children`. No slugs, no `microOf`, no per-app copies.

```
geo/
  README.md                # this file — shape + rules
  index.json               # countries: [{ code, file, updatedAt }]
  countries/
    IN.json                # SKELETON: states -> city names only (~2.7 KB)
    IN/
      index.json           # manifest: [{ city, state, file, placesFile, areaCount, placeCount, updatedAt }]
      cities/
        pune.json          # legacy: areas only ({ name, lat, lon })
        pune.places.json   # Places Dataset: the searchable list (fetched lazily)
        bengaluru.json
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

## Node shape (recursive, same at every level)

```jsonc
{ "name": "Hinjewadi", "lat": 18.5913, "lon": 73.7389, "children": [{ "name": "Hinjewadi Phase 1" }] }
// leaf: { "name": "Baner", "lat": 18.559, "lon": 73.7773 }   — children omitted or []
```

- `lat` / `lon` are the mean of the OSM `center` of every element merged into
  that area. They can be `null` for manual entries (no OSM source); consumers
  treat missing coordinates as "no point" (e.g. skip it as a radius centre).

- `IN.json`: `states[] -> cities[{ name }]`. State/city are just *levels* — a
  state-first app reads level 1, Roomingo reads city then lazy-loads places.
- `IN/cities/<city>.json`: `{ schema, country, city, state, updatedAt, areas[] }`
  — same node shape, full subtree. Empty `areas` in skeleton = "fetch the file".
- Display names only. Rename = fix `name` in place; git history is the audit
  trail. Stored listing rows keep the plain string.
- Additive only: add nodes/files, never restructure levels (would break pinned
  CDN consumers). Depth unbounded — chowk under phase under area just nests.

## Places Dataset — `cities/<city>.places.json`

The searchable list. One entry per place, built offline from OSM (plus promoted
user signals) — apps search it locally, no geocoder at run time.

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
  without one is not in this file (it may still be in the legacy `areas` list).
- `name` = canonical display string (trimmed, not lowercased).
- `source` = `osm` (pipeline) | `user` (promotion). Audit only.
- One entry per place → search cannot return duplicates.
- The legacy `cities/<city>.json` (`areas[]`) stays published until every
  client reads `.places.json`; the manifest row carries both counts.

## `schema` field (not a version folder)

`{ "schema": 1 }` = "this file follows the node-shape contract". Git commits are
the versions; jsDelivr `@<commit>` pins exact ones. Old apps ignore unknown keys
and keep working.

## Editing (GitHub web UI, no app release)

1. Area change: edit `IN/cities/<city>.json`, bump its `updatedAt` + the matching
   manifest row (`areaCount` must equal `areas.length`).
2. New city: add `{ "name" }` to `IN.json` skeleton (+ city file if areas known).
3. Bump `IN.json` `updatedAt` + `index.json` row for the country.
4. Live in minutes via `https://cdn.jsdelivr.net/gh/lazylemonlab/databox@main/geo/...`
5. Apps bundle skeleton + top city files as fallback; fetch fail → bundled copy.
   Pages must never break offline.

## Sources

- Cities/states: `dr5hn/countries-states-cities-database` snapshot (roomingo-web
  `scripts/sync-locations.mjs` regenerates the city list; areas preserved).
- Areas/micro: curated seed (Pune/Hinjewadi deep sample) -> over time
  `SELECT DISTINCT area` from own listings (self-improving data).
