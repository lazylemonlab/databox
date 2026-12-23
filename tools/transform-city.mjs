// GENERIC transform — one script for every city.
//
//   node tools/transform-city.mjs pune
//
// Input : _incoming/<slug>.areas.json    (raw OSM, from fetch-city.mjs)
//         _incoming/<slug>.squares.json  (raw place=square — merged, D10)
//         tools/overrides/<slug>.mjs     (your decisions — optional, survives re-fetch)
// Output: _incoming/<slug>.transformed.json  (REVIEW FILE — geo/ untouched)
//
// Deterministic + idempotent: re-running with a fresh OSM pull keeps every
// prior decision (overrides are keyed by FOLDED key), so only genuinely new
// names show up as new. Area is the LAST level — the list is flat, no children.
//
// The output IS the Places Dataset: one entry per place, with a stable id
// (lib/places.mjs never renumbers a published id) and a source. A place needs
// a point because a listing requires lat/lon, so an entry without coordinates
// cannot be a place — a manual override entry without them is skipped.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DEFAULT_RULES, MIN_NAME_LEN } from './lib/geo-rules.mjs';
import { foldKey, titleCase } from './lib/names.mjs';
import { assignPlaceIds, cleanPlace } from './lib/places.mjs';
import { cityPaths, loadOverrides, resolveCity, today } from './lib/city.mjs';

const city = resolveCity();
const P = cityPaths(city);
const OV = await loadOverrides(city.slug);

if (!existsSync(P.raw)) {
  console.error(`\n Missing ${P.raw}\n Run first: node tools/fetch-city.mjs ${city.slug}\n`);
  process.exit(1);
}

const round6 = (v) => Math.round(v * 1e6) / 1e6;

/** Mean of the coordinates present in a group of rows (null when none have one). */
function meanCoord(rows) {
  const withCoords = rows.filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon));
  if (!withCoords.length) return { lat: null, lon: null, coords: 0 };
  const lat = withCoords.reduce((s, r) => s + r.lat, 0) / withCoords.length;
  const lon = withCoords.reduce((s, r) => s + r.lon, 0) / withCoords.length;
  return { lat: round6(lat), lon: round6(lon), coords: withCoords.length };
}

/** Combine two already-averaged coordinate sets, weighted by their counts. */
function mergeCoord(a, b) {
  const total = (a.coords ?? 0) + (b.coords ?? 0);
  if (!total) return { lat: null, lon: null, coords: 0 };
  const lat = ((a.lat ?? 0) * (a.coords ?? 0) + (b.lat ?? 0) * (b.coords ?? 0)) / total;
  const lon = ((a.lon ?? 0) * (a.coords ?? 0) + (b.lon ?? 0) * (b.coords ?? 0)) / total;
  return { lat: round6(lat), lon: round6(lon), coords: total };
}

const rows = JSON.parse(readFileSync(P.raw, 'utf8'));
const squares = existsSync(P.squares) ? JSON.parse(readFileSync(P.squares, 'utf8')) : [];

const dropRes = DEFAULT_RULES.dropPatterns.map((p) => new RegExp(p, 'i'));
const keepVillages = new Set((OV.keepVillages ?? []).map(foldKey));

// 1. Filter — drop micro names (societies/shops/…), hamlets, non-kept villages.
//    Squares come from their own OSM query (place=square) and are kept as-is:
//    'square' is not in keepKinds, so the kind filter below would drop them.
const kept = [];
const dropped = { short: 0, micro: 0, hamlet: 0, village: 0 };
const squareRows = squares.map((s) => ({ ...s, kinds: s.kinds ?? ['square'] }));
for (const r of [...rows, ...squareRows]) {
  const name = (r.name ?? '').trim();
  if (name.length < MIN_NAME_LEN || /^\d+$/.test(name)) { dropped.short++; continue; }
  if (dropRes.some((re) => re.test(name))) { dropped.micro++; continue; }
  const kinds = r.kinds ?? [];
  if (kinds.includes('square')) { kept.push(r); continue; }
  const isKeptKind = kinds.some((k) => DEFAULT_RULES.keepKinds.includes(k));
  const isVillage = kinds.some((k) => DEFAULT_RULES.villageKinds.includes(k));
  if (kinds.includes('hamlet') && !isKeptKind) { dropped.hamlet++; continue; }
  if (isVillage && !isKeptKind && !keepVillages.has(foldKey(name))) { dropped.village++; continue; }
  kept.push(r);
}

// 2. Merge on folded key (w>v, ee>i…) — canonical = your override, else most hits.
//    A square sharing a name with an area lands in the same group, so one
//    place is never listed twice.
const groups = new Map();
for (const r of kept) {
  const k = foldKey(r.name);
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(r);
}
const mergedKeyed = [];
for (const [k, g] of groups) {
  g.sort((a, b) => b.hits - a.hits);
  const hits = g.reduce((s, x) => s + x.hits, 0);
  const display = titleCase(OV.canonical[k] ?? g[0].name);
  mergedKeyed.push({ name: display, hits, variants: g.map((x) => x.name), ...meanCoord(g) });
}

// 3. Display dedupe — two folded keys landing on the same display name are one place.
const byDisplay = new Map();
for (const m of mergedKeyed) {
  const d = m.name.toLowerCase();
  const prev = byDisplay.get(d);
  if (!prev) byDisplay.set(d, m);
  else {
    prev.hits += m.hits;
    prev.variants.push(...m.variants);
    Object.assign(prev, mergeCoord(prev, m));
  }
}

// 4. Explicit drops, then manual entries (names with no OSM source).
const dropSet = new Set((OV.drop ?? []).map(foldKey));
const areas = [...byDisplay.values()].filter((m) => !dropSet.has(foldKey(m.name)));
const manualSkipped = [];
for (const m of OV.manual ?? []) {
  const name = titleCase(m.name ?? m);
  if (areas.some((x) => x.name.toLowerCase() === name.toLowerCase())) continue;
  // A manual entry carries its own lat/lon; without a point it cannot be a
  // place (a listing needs coordinates), so it is reported and left out.
  if (!Number.isFinite(m.lat) || !Number.isFinite(m.lon)) {
    manualSkipped.push(name);
    continue;
  }
  areas.push({ name, hits: 0, variants: ['(manual)'], lat: m.lat, lon: m.lon, coords: 1 });
}

// 5. Sort A-Z, then emit the Places Dataset — one entry per entry with a point.
areas.sort((a, b) => a.name.localeCompare(b.name));
const mergedVariants = areas
  .filter((a) => a.variants.length > 1)
  .map((a) => `${a.name} <= ${a.variants.join(' / ')}`);
const keptNames = new Set(kept.map((r) => foldKey(r.name)));
const squaresMerged = squareRows
  .map((s) => s.name)
  .filter((name) => keptNames.has(foldKey(name)));

const existingPlaces = existsSync(P.placesFile)
  ? (JSON.parse(readFileSync(P.placesFile, 'utf8')).places ?? [])
  : [];
const places = assignPlaceIds(
  areas
    .filter((a) => Number.isFinite(a.lat) && Number.isFinite(a.lon))
    .map((a) => ({ name: a.name, lat: a.lat, lon: a.lon, source: 'osm' })),
  existingPlaces,
).map(cleanPlace);

const out = {
  schema: 1,
  country: { code: city.country, name: city.countryName },
  city: city.city,
  state: city.state,
  updatedAt: today(),
  source: `OSM Overpass one-shot (bbox ${city.bbox}) + tools/overrides/${city.slug}.mjs`,
  placeCount: places.length,
  places,
};
writeFileSync(P.transformed, JSON.stringify(out, null, 2));

const noPoint = areas.length - places.length;
console.log(
  `\n${city.city}: kept=${kept.length} dropped=${JSON.stringify(dropped)} ` +
    `merged=${mergedVariants.length} places=${places.length}` +
    `${noPoint > 0 ? ` (${noPoint} entry/entries without a point)` : ''}`,
);
if (mergedVariants.length) {
  console.log('--- auto-merged variants ---');
  console.log(mergedVariants.join('\n'));
}
if (squaresMerged.length) {
  console.log(`\n--- ${squaresMerged.length} chowk(s) merged from the squares query ---`);
  console.log(squaresMerged.join(' | '));
}
if (manualSkipped.length) {
  console.log(`\n--- ${manualSkipped.length} manual override entry(ies) skipped (no lat/lon) ---`);
  console.log(manualSkipped.join(' | '));
}
console.log(`\nSTOP — review ${P.transformed}`);
console.log(`Promote when happy: node tools/promote-city.mjs ${city.slug}`);

