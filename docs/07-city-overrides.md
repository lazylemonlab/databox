# 07 - Per-city overrides

`config/cities/<bucket id>.json` holds everything that applies to **one**
bucket: the app-facing display name, spellings, and extra areas/places that OSM
does not have.

- The file name must match a bucket `id` in `config/cities.json` (e.g.
  `pune.json` for `pune`).
- Files starting with `_` are ignored, so `_template.json` is a safe example.
- Everything is applied at **build** time. After editing, rebuild and validate.
- Common rules for every bucket live in `config/overrides.json`; a city file
  overrides them.

## Fields

| field | required | what it does |
|-------|----------|--------------|
| `displayName` | no | name shown in the app (`cities.json` `n`). `null`/omitted keeps the default from `config/cities.json`. |
| `names` | no | exact full-name -> canonical display name (case/whitespace insensitive) |
| `displayTokens` | no | single word -> canonical spelling, applied to every name in the bucket |
| `tokenAliases` | no | single word -> normalised word, used only for the dedupe key |
| `dropTokens` | no | words removed from the dedupe key (society/legal noise) |
| `addAreas` | no | extra areas: `{ "n": "...", "lat": 18.6, "lon": 73.7, "t": "manual" }` |
| `addPlaces` | no | extra places: `{ "n": "...", "lat": 18.6, "lon": 73.7, "a": "Area", "t": "manual" }` |

`t` is optional (default `manual`). `a` on a place is optional: when set it
must be an area in the same bucket or the bucket's display name, otherwise the
build fails with a clear error. When omitted, the normal parent rules apply
(nearest area).

Manual records get a very high richness score, so if OSM already has a feature
with the same name nearby the manual entry wins the dedupe.

## Examples

Rename the city in the app (the default in `config/cities.json` stays):

```json
{
  "schema": 1,
  "displayName": "Pune"
}
```

Fix a spelling everywhere in the bucket:

```json
{
  "displayTokens": { "hinjawadi": "Hinjewadi" }
}
```

Merge several OSM spellings into one name:

```json
{
  "names": {
    "pcmc": "Pimpri-Chinchwad",
    "pimpri": "Pimpri-Chinchwad",
    "chinchwad": "Pimpri-Chinchwad"
  }
}
```

Add an area and a place OSM is missing (coordinates are `[lat, lon]`):

```json
{
  "addAreas": [{ "n": "Tarwala Nagar", "lat": 19.99, "lon": 73.78 }],
  "addPlaces": [
    { "n": "Bhujbal Knowledge City", "lat": 19.99, "lon": 73.78, "a": "Nashik" }
  ]
}
```

## Notes

- `lat`/`lon` must be inside the India bbox (`lat 6..38, lon 68..98`); this
  catches swapped coordinates. They do not have to be inside the bucket bbox.
- `displayTokens` keys are single words. Use `names` for a multi-word override.
- Changing names changes shard keys (`name -> first 2 alphanumerics`), so
  rebuild, `validate`, then re-publish. Only shards whose `sha256` changed are
  uploaded.
- Files are validated strictly: an unknown key or a malformed entry fails the
  build with the file name and the index of the bad entry.

## Adding a new city file

1. Copy `config/cities/_template.json` to `config/cities/<bucket id>.json`.
2. Fill in only the fields you need and delete the rest.
3. `npm test`, then rebuild and `validate`.
