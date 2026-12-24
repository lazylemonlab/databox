# 06 - Extraction rules, and how to change them

Everything the dataset contains is decided in four places:

| what | file |
|------|------|
| which OSM features become records | `pipeline/lib/extract.js` (`classify`) |
| which bucket a record lands in | `config/cities.json` |
| how names are spelled / merged | `config/aliases.json` |
| dedupe, parent area, shard split | `pipeline/lib/assemble.js`, `pipeline/lib/shard.js` |

Change any of them, run `npm test`, rebuild, `validate`, done.

---

## 1. What becomes a record

Only features with a non-empty `name` or `name:en`.

**Areas (`"k":"a"`)** - `place` is one of:

```text
city, town, suburb, quarter, neighbourhood, locality
```

**Places (`"k":"p"`)** - any of:

```text
landuse=residential
building=apartments
building=residential
building=yes  AND (addr:street OR addr:suburb OR addr:neighbourhood
                   OR the name matches the residential vocabulary)
```

The residential vocabulary (`RESIDENTIAL_NAME_RE` in `extract.js`):

```text
apartment, apt, residency, society, co-op, coop, housing, enclave, heights,
tower(s), villa(s), complex, CHS, CHSL, nagar, colony
```

`building=yes` + that regex is deliberately broad: most Indian apartment
blocks are mapped as `building=yes` with a name like "XYZ Residency".

Areas win over places: a polygon with `place=suburb` **and**
`landuse=residential` is an area.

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

## 3. Aliases (`config/aliases.json`)

Applied at **build** time, so the published shards already contain the
canonical spelling.

```json
{ "cities": { "pune": {
    "names":        { "hinjewadi": "Hinjawadi", "pcmc": "Pimpri-Chinchwad" },
    "tokenAliases": { "hinjewadi": "hinjawadi", "shree": "shri" },
    "dropTokens":   ["chs", "chsl", "society", "ltd"] } } }
```

- `names` - full-name override (case/whitespace insensitive). Changes the
  **display name** and therefore the dedupe key.
- `tokenAliases` - per-word normalisation used only for the dedupe key.
- `dropTokens` - words removed from the dedupe key, so
  `Shree Residency CHS` and `Shri Residency` collapse into one record.
- `global` applies to every bucket; a city block overrides it.

Typical uses: one-off spelling fixes (`Hinjewadi` -> `Hinjawadi`), merging two
OSM spellings of the same locality (`Greater Kailash 1` vs `Greater Kailash I`),
and stripping society noise.

---

## 4. Dedupe

Same normalised name **and** same kind within **150 m** -> one record
(`DEDUPE_RADIUS_M` in `assemble.js`).

The survivor is chosen by richness:

- +4 polygon (vs node)
- +2 `addr:suburb`, +2 `addr:neighbourhood`, +1 `addr:street`
- +1 both `name` and `name:en`
- +0.25 per tag, capped at 8 tags

Then ties break alphabetically so builds stay reproducible.

---

## 5. Parent area for every place

In order:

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
4. **The bucket display name**, if the bucket has no areas at all.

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
| which features qualify | `extract.js` -> `classify()` | see section 1 |
| residential name words | `extract.js` -> `RESIDENTIAL_NAME_RE` | see section 1 |
| India bbox | `config/cities.json` -> `india_bbox` | `[6, 68, 38, 98]` |
| buckets + bboxes | `config/cities.json` | 80 metro, 35 state |
| spellings / merges | `config/aliases.json` | pune block + global tokens |
| dedupe radius | `assemble.js` -> `DEDUPE_RADIUS_M` | 150 m |
| parent search radius | `assemble.js` -> `PARENT_RADIUS_M` | 5000 m |
| split threshold | `normalize.js` -> `SHARD_SPLIT_THRESHOLD_BYTES` | 60 KB |
| coordinate precision | `geo.js` -> `round5` | 5 decimals (~1.1 m) |

After changing any of them: `npm test`, rebuild, `validate`, `inspect`.

---

## 8. Real numbers (Geofabrik `india-latest.osm.pbf`, Dec 2026)

```text
input          1.72 GB, 263,701,721 nodes / 30,346,244 ways / 207,250 relations scanned
candidates     79,427 ways + 34,587 nodes + 2,137 relations -> 116,149 raw features
after dedupe   32,145 areas + 79,902 places = 112,047 records
parents        532 from addr tags (106 areas synthesized), 74,842 from nearest-5km,
               4,528 from nearest-in-bucket, 0 bucket fallbacks
output         13,257 objects, 3.8 MB gzipped, 115 buckets
runtime        82 s build + 10 s validate
```

Largest buckets: `kl-rest` 24,121, `mumbai` 14,439, `bengaluru` 8,768,
`delhi` 6,673, `pune` 4,914, `hyderabad` 4,373.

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
  also carry an address tag. Add the noise to `dropTokens` or narrow
  `classify()` if it bothers you.
- **Version folders accumulate on R2.** Old `v*` folders are never deleted
  unless you pass `upload --prune`.
- **Shards are keyed by name, not by content.** Re-running a build for the same
  version replaces that folder; the uploader then pushes only the shards whose
  sha256 actually changed.
