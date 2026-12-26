# 06 - Extraction rules, and how to change them

Everything the dataset contains is decided in four places:

| what | file |
|------|------|
| which OSM features become records | `config/extract.json` |
| which bucket a record lands in | `config/cities.json` |
| how names are spelled / merged | `config/overrides.json` + `config/cities/<id>.json` |
| per-city display name, manual areas/places | `config/cities/<id>.json` |
| dedupe, parent area, shard split | `pipeline/lib/assemble.js`, `pipeline/lib/shard.js` |

Change any of them, run `npm test`, rebuild, `validate`, done.

---

## 1. What becomes a record (`config/extract.json`)

Only features with a non-empty `name` or `name:en`.

Everything else is decided by the ordered `rules` list in `config/extract.json`.
Rules are tried top to bottom and the **first match wins**:

| rule id | k | matches | record `t` |
|---------|---|---------|------------|
| `place` | `a` | `place` = city, town, suburb, quarter, neighbourhood, locality, village, hamlet | `place=<value>` |
| `junction` | `a` | `junction` = yes, roundabout, mini_roundabout | `junction=<value>` |
| `highway-junction` | `a` | `highway` = traffic_signals, motorway_junction, mini_roundabout | `highway=<value>` |
| `amenity-college` | `p` | `amenity` = college, university | `amenity=<value>` |
| `landuse-residential` | `p` | `landuse` = residential | `landuse=residential` |
| `building-residential` | `p` | `building` = apartments, residential | `building=<value>` |
| `building-address` | `p` | `building` = yes **and** an `addr:*` tag | `building=yes` |
| `building-name` | `p` | `building` = yes **and** the name looks residential | `building=yes` |

`k = "a"` is an area / locality, `k = "p"` is a place (society, apartment
block, college, ...).

Rule fields:

| field | meaning |
|-------|---------|
| `id` | unique label for reports |
| `k` | `"a"` or `"p"` |
| `when` | `{ "<osm key>": ["<value>", ...] }` — the feature must carry one of these values |
| `require` | optional list of OSM keys; at least one must be present (AND with `when`) |
| `nameMatches` | optional case-insensitive regex the name must match |
| `t` | optional value stored in the record's `t`; default is `"<key>=<actual value>"` |
| `enabled` | optional; `false` switches the rule off without deleting it |

The residential vocabulary used by `building-name`:

```text
apartment, apt, residency, society, co-op, coop, housing, enclave, heights,
tower(s), villa(s), complex, CHS, CHSL, nagar, colony
```

`building=yes` + that regex is deliberately broad: most Indian apartment
blocks are mapped as `building=yes` with a name like "XYZ Residency".

`pipeline/lib/extract.js` derives the tag keys it keeps from the rules, so
adding a new `when` / `require` key here is enough — no code change.

**To export less**, delete a value or a whole rule (or set `"enabled": false`)
and rebuild. For example, removing `"village"` and `"hamlet"` from the `place`
rule drops ~276k rural area records from the all-India build.

Areas win over places: a polygon with `place=suburb` **and**
`landuse=residential` matches `place` first and becomes an area.

Nodes, ways and multipolygon relations are all eligible. Ways/multipolygons are
collapsed to one point:

- closed ring -> shoelace centroid (so a long thin polygon does not drift),
- open way -> mean of its points,
- multipolygon -> area-weighted centroid over all member rings (nested
  relations are followed).

Anything outside `lat 6..38, lon 68..98` is dropped.

---

## 2. Buckets (`config/cities.json`)

```json
{ "id": "pune", "n": "Pune & Pimpri-Chinchwad", "kind": "metro", "state": "mh",
  "bbox": [18.35, 73.62, 18.72, 74.05] }
```

- `id` is the folder name and the `c` value on every record. **Keep it stable**:
  apps cache by it.
- `n` is the **default** display name. The app-facing name can be overridden
  per city with `displayName` in `config/cities/<id>.json` (see
  [07-city-overrides.md](07-city-overrides.md)).
- `kind: "metro"` = a metro area, possibly several twin cities merged
  (`pune` = Pune + Pimpri-Chinchwad, `mumbai` = Mumbai + Thane + Navi Mumbai,
  `delhi` = Delhi + Noida + Gurugram + Ghaziabad + Faridabad,
  `kolkata` = Kolkata + Howrah).
- `kind: "state"` = the fallback for everything else in that state
  (`mh-rest`, `ka-rest`, ...).

### Why the fallback folders look like `mh-rest`

They are **ISO 3166-2:IN state codes** plus the suffix `-rest` = "everything in
that state that no metro box covers". Full list (35):

```text
jk-rest Jammu & Kashmir        la-rest Ladakh            hp-rest Himachal Pradesh
pb-rest Punjab                 hr-rest Haryana           uk-rest Uttarakhand
dl-rest Delhi (outside box)    rj-rest Rajasthan         up-rest Uttar Pradesh
br-rest Bihar                  jh-rest Jharkhand         wb-rest West Bengal
sk-rest Sikkim                 as-rest Assam             ar-rest Arunachal Pradesh
nl-rest Nagaland               mn-rest Manipur           mz-rest Mizoram
tr-rest Tripura                ml-rest Meghalaya         mp-rest Madhya Pradesh
ct-rest Chhattisgarh           or-rest Odisha            ap-rest Andhra Pradesh
tg-rest Telangana              ka-rest Karnataka         kl-rest Kerala
tn-rest Tamil Nadu             py-rest Puducherry        mh-rest Maharashtra
ga-rest Goa                    gj-rest Gujarat           dd-rest Daman, Diu & DNH
ld-rest Lakshadweep            an-rest Andaman & Nicobar
```

`dd-rest` covers Daman, Diu and Dadra & Nagar Haveli together (one bucket).
The 80 metro buckets use plain city names: `mumbai pune delhi bengaluru
hyderabad chennai kolkata ahmedabad ...` (full list: `node -e
"console.log(require('./config/cities.json').buckets.filter(b=>b.kind==='metro').map(b=>b.id).join(' '))"`).

**Renaming a bucket** (e.g. `mh-rest` -> `maharashtra-rest`) means editing `id`
in `config/cities.json` and rebuilding. It is free before the first publish and
a breaking change for the app afterwards, because `id` is both the folder name
and the `c` field on every record.

Assignment = **smallest bbox containing the point, metro always beating state**.
A point in no bucket is dropped (`droppedOutsideBucket` in the build report).

To add a city: append a bucket, run `npm test`, rebuild. To widen a metro, grow
its bbox.

---

## 3. Names, aliases and per-city overrides

Name overrides are applied at **build** time, so the published shards already
contain the canonical spelling. There are two layers:

- `config/overrides.json` — common rules for every bucket.
- `config/cities/<id>.json` — per-city rules; override the common ones.

Both use the same name fields:

```json
{ "names":         { "hinjewadi phase 2": "Hinjewadi Phase 2" },
  "displayTokens": { "hinjawadi": "Hinjewadi" },
  "tokenAliases":  { "hinjawadi": "hinjewadi" },
  "dropTokens":    ["chs", "ltd"] }
```

- `names` - exact full-name override (case/whitespace insensitive). Changes the
  **display name** and therefore the dedupe key.
- `displayTokens` - per-word display fix applied to every name in the bucket.
  `"hinjawadi": "Hinjewadi"` turns `Hinjawadi Hills` into `Hinjewadi Hills` and
  `Aspiria Society, Hinjawadi, Pune` into `Aspiria Society, Hinjewadi, Pune`.
- `tokenAliases` - per-word normalisation used only for the dedupe key.
- `dropTokens` - words removed from the dedupe key, so
  `Shree Residency CHS` and `Shri Residency` collapse into one record.

A city file additionally supports `displayName` and manual records
(`addAreas`, `addPlaces`). See
[07-city-overrides.md](07-city-overrides.md) for the full reference.

Typical uses: one-off spelling fixes (`Hinjewadi`), merging two OSM spellings of
the same locality (`Greater Kailash 1` vs `Greater Kailash I`), shortening the
app-facing city name (`Pune` instead of `Pune & Pimpri-Chinchwad`), and adding
a locality or landmark OSM does not have.

---

## 4. Dedupe

Same normalised name **and** same kind collapse to one record when they are
within:

- **300 m** when both come from the same source type (`DEDUPE_RADIUS_M`),
- **1000 m** when they come from different source types
  (`CROSS_TYPE_DEDUPE_RADIUS_M`) — e.g. a society mapped both as
  `landuse=residential` and as `building=apartments` is almost always the same
  place.

The survivor is chosen by richness (manual overrides score 1000, so they always
win):

- +4 polygon (vs node)
- +2 `addr:suburb`, +2 `addr:neighbourhood`, +1 `addr:street`
- +1 both `name` and `name:en`
- +0.25 per tag, capped at 8 tags

Then ties break alphabetically so builds stay reproducible.

---

## 5. Parent area for every place

In order:

0. **Manual parent** from `config/cities/<id>.json` `addPlaces[].a`. It must be
   an area in the same bucket or the bucket display name; otherwise the build
   fails with the file name and the place name.
1. **`addr:suburb` / `addr:neighbourhood` tag.** Cleaned first: first value of a
   `;` list, 3-60 chars, must contain a letter. Matched against existing areas
   with the dedupe key (so aliases apply).
   If it matches no area, the name is kept **and an area record is synthesized**
   for it, positioned at the centroid of the places that point at it, with
   `t` = `addr:suburb` / `addr:neighbourhood`. That keeps the rule "every
   `a` exists as an area record" true. (Real example: Delhi's *Mandawali* is
   referenced by 30 buildings but is not mapped as a `place=*`.)
2. **Nearest area within 5 km** (`PARENT_RADIUS_M`), searched globally across all
   buckets - a place in `mh-rest` next to Mumbai correctly inherits *Andheri*.
3. **Nearest area inside the same bucket** (no distance limit).
4. **The bucket display name** (`displayName` if overridden, else `n`), if the
   bucket has no areas at all.

`validate` enforces 1-4: a place whose `a` is neither an area in the dataset nor
the bucket display name is a hard failure.

---

## 6. Shards and the 60 KB split

- Records are grouped by `shardKey(name, 2)` - the first two alphanumeric
  characters of the display name, lowercased, diacritics stripped, padded with
  `_` when the name is shorter than 2 characters. Digits and `_` in file names
  are therefore normal, not corruption:

  | record name | shard file | why |
  |-------------|-----------|-----|
  | `Wakad` | `wa.json` | `wa` |
  | `Ishanya` | `is.json` | `is` |
  | `A B C Residency` | `ab.json` | spaces are not alphanumeric |
  | `10 Downing Street` | `10.json` | starts with digits |
  | `12A Residency` | `12.json` | digits |
  | `7th Avenue` | `7t.json` | digit + `t` |
  | `X` | `x_.json` | 1-char name, padded with `_` |
  | `42` | `42.json` | digits only |

  An app must treat "computed key -> 404" as "no matches", never as an error.
- Within a shard, records are sorted by normalised name, then kind, then
  coordinates, so the gzip output is byte-for-byte reproducible.
- If a 2-char shard exceeds **60 KB gzipped**
  (`SHARD_SPLIT_THRESHOLD_BYTES` in `normalize.js`) it is replaced by 3-char
  children (`sh/shi.json`, ...) and `"sh"` is listed in `cities.json` -> `split`.

In practice the all-India build has **no split shards**: the biggest is 26 KB
(`kl-rest/ka.json`). The split exists for future growth and is covered by tests.

---

## 7. Knobs, in one table

| knob | where | default |
|------|-------|---------|
| which features qualify | `config/extract.json` -> `rules` | see section 1 |
| residential name words | `config/extract.json` -> `building-name.nameMatches` | see section 1 |
| India bbox | `config/cities.json` -> `india_bbox` | `[6, 68, 38, 98]` |
| buckets + bboxes | `config/cities.json` | 80 metro, 35 state |
| default bucket names | `config/cities.json` -> `n` | e.g. `Pune & Pimpri-Chinchwad` |
| app-facing bucket names | `config/cities/<id>.json` -> `displayName` | falls back to `n` |
| common spellings / merges | `config/overrides.json` | global tokens + drop tokens |
| per-city spellings / merges | `config/cities/<id>.json` | pune: Hinjewadi, PCMC, ... |
| manual areas / places | `config/cities/<id>.json` -> `addAreas` / `addPlaces` | none |
| dedupe radius (same type) | `assemble.js` -> `DEDUPE_RADIUS_M` | 300 m |
| dedupe radius (cross type) | `assemble.js` -> `CROSS_TYPE_DEDUPE_RADIUS_M` | 1000 m |
| parent search radius | `assemble.js` -> `PARENT_RADIUS_M` | 5000 m |
| split threshold | `normalize.js` -> `SHARD_SPLIT_THRESHOLD_BYTES` | 60 KB |
| coordinate precision | `geo.js` -> `round5` | 5 decimals (~1.1 m) |

After changing any of them: `npm test`, rebuild, `validate`, `inspect`.

---

## 8. Real numbers (Geofabrik `india-latest.osm.pbf`, Dec 2026)

```text
input          1.72 GB, 263,701,721 nodes / 30,346,244 ways / 207,250 relations scanned
candidates     89,183 ways + 322,007 nodes + 2,359 relations -> 413,547 raw features
after dedupe   316,245 areas + 88,684 places = 404,929 records
parents        569 from addr tags (114 areas synthesized), 87,513 from nearest-5km,
               602 from nearest-in-bucket, 0 bucket fallbacks
output         17,683 objects, 8.4 MB gzipped, 115 buckets
runtime        95 s build + 14 s validate
```

Largest metro buckets: `mumbai` 15,103, `bengaluru` 10,236, `delhi` 7,301,
`pune` 5,329, `hyderabad` 5,238. Largest state buckets: `kl-rest` 36,674,
`mp-rest` 34,937, `tn-rest` 28,432, `ct-rest` 26,145, `tg-rest` 25,727.

Most of the growth over the earlier build is `place=village` (180,084) and
`place=hamlet` (96,581); the rest is `junction=*` (~7,200), `amenity=college`
(8,403) and `amenity=university` (1,574).

---

## 9. Known behaviours

- **State buckets are rectangles.** Near a state border a point can land in the
  neighbouring `*-rest` bucket. Metro boxes are the ones that matter and are
  covered by tests.
- **Synthesized areas** (`t` = `addr:suburb` / `addr:neighbourhood`) exist only
  because a tag named them. Their position is the centroid of the places that
  reference them, not a surveyed centroid. Apps can tell them apart by `t`.
- **Cross-bucket parents are normal.** A place can inherit an area from a
  neighbouring bucket via the 5 km rule, so an app should treat `a` as a label
  and look the area record up by name (not assume it is in the same folder).
- **Orphan-free by construction.** If a bucket has no areas, its places get the
  bucket display name, so `a` is never empty.
- **`building=yes` noise.** Very generic names ("Building A") can slip in if they
  also carry an address tag. Add the noise to `dropTokens` or switch off /
  narrow the `building-address` rule in `config/extract.json` if it bothers you.
- **Villages and hamlets are included by default.** `place=village|hamlet` adds
  ~276k rural areas to the all-India build. Remove those two values from the
  `place` rule in `config/extract.json` if you only want urban localities.
- **Version folders accumulate on R2.** Old `v*` folders are never deleted
  unless you pass `upload --prune`.
- **Shards are keyed by name, not by content.** Re-running a build for the same
  version replaces that folder; the uploader then pushes only the shards whose
  sha256 actually changed.
