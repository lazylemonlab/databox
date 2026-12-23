// PROMOTION — fold production listing signals into the Places Dataset.
//   node tools/promote-places.mjs                     every city in the signals file
//   node tools/promote-places.mjs --city pune         one city only
//   node tools/promote-places.mjs --dry-run           print, write nothing
//   node tools/promote-places.mjs --osm               also OSM-confirm held names
//   node tools/promote-places.mjs --signals <file>    use another signals file
//
// Input : tools/place-signals.json — ONE committed file for every city, holding
//         the grouped `place_id IS NULL` aggregate exported from PROD (PLAN §S5).
//         Every row carries its `city`, so the script routes it to that city's
//         places file; re-running the same file is a no-op (a name or id already
//         in the dataset is skipped), so the operator keeps editing that one
//         file — append new places, or paste a fresh export over it.
// Output: geo/countries/<CC>/cities/<slug>.places.json + manifest placeCount,
//         once per city that actually gained a place.
//
// Gate (D9): a contributed place enters the dataset when
//   users >= 2  OR  its normalized name is listed in tools/overrides/<slug>.mjs
//   `promote: [...]`  OR  --osm confirms an exact OSM name inside the bbox.
// Everything else is held (printed, not written).
// Manual / operator-run on purpose (D13) — no cron, no automation.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { FETCH_RULES } from './lib/geo-rules.mjs';
import { normKey } from './lib/names.mjs';
import { assignPlaceIds, cleanPlace, placesDoc } from './lib/places.mjs';
import { bumpManifest } from './lib/manifest.mjs';
import {
  SIGNALS_FILE,
  cityPaths,
  fail,
  findCity,
  loadOverrides,
  loadRegistry,
  sleep,
  today,
} from './lib/city.mjs';

const argv = process.argv;
const dryRun = argv.includes('--dry-run');
const confirmOsm = argv.includes('--osm');
const opt = (name) => {
  const i = argv.indexOf(name);
  return i > -1 ? argv[i + 1] : null;
};
const signalsFile = opt('--signals') ?? SIGNALS_FILE;
const cityFilter = opt('--city');

if (cityFilter && !findCity(cityFilter)) {
  fail(
    `Unknown city "${cityFilter}".\n\nKnown cities: ` +
      loadRegistry()
        .map((c) => c.slug)
        .join(', '),
  );
}

if (!existsSync(signalsFile)) fail(`Missing signals file: ${signalsFile}`);
const rawSignals = JSON.parse(readFileSync(signalsFile, 'utf8'));
const signals = Array.isArray(rawSignals)
  ? rawSignals
  : (rawSignals.rows ?? rawSignals.signals ?? []);
if (!signals.length) {
  console.log(`\nNo signals in ${signalsFile} — nothing to promote.`);
  process.exit(0);
}

// Route every row to its city. `city` (display name) or `city_key` (lowercased)
// must match a row in tools/cities.json; rows without one fall back to --city.
const byCity = new Map();
const unknownCity = [];
for (const row of signals) {
  const label = row.city ?? row.city_key ?? cityFilter;
  const entry = findCity(label);
  if (!entry) {
    unknownCity.push({
      label: label ?? '(no city)',
      name: row.sample_place ?? row.place ?? row.key,
    });
    continue;
  }
  if (cityFilter && entry.slug !== String(cityFilter).toLowerCase()) continue;
  if (!byCity.has(entry.slug)) byCity.set(entry.slug, { city: entry, rows: [] });
  byCity.get(entry.slug).rows.push(row);
}
if (cityFilter && !byCity.size) {
  console.log(`\nNo signal rows for city "${cityFilter}" in ${signalsFile}.`);
  process.exit(0);
}

let osmLookups = 0;

/** Exact (case-insensitive) OSM name match inside the city bbox. */
async function osmConfirms(name, city) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&');
  const q =
    `[out:json][timeout:${FETCH_RULES.timeoutS}];` +
    `(nwr["name"~"^${escaped}$",i](${city.bbox}););out center tags;`;
  for (const mirror of FETCH_RULES.mirrors) {
    try {
      const res = await fetch(`${mirror}?data=${encodeURIComponent(q)}`, {
        headers: { 'User-Agent': 'databox-geo-promote (one-shot, low volume)' },
      });
      if (!res.ok) continue;
      const json = await res.json();
      return (json.elements ?? []).length > 0;
    } catch {
      // next mirror
    }
  }
  return false;
}

const byGate = (a, b) =>
  Number(b.users ?? 0) - Number(a.users ?? 0) ||
  Number(b.listings ?? 0) - Number(a.listings ?? 0) ||
  String(a.key ?? '').localeCompare(String(b.key ?? ''));

async function promoteCity(city, rows) {
  const P = cityPaths(city);
  const result = { city, total: rows.length, added: [], held: [], skipped: [], missing: false };
  if (!existsSync(P.placesFile)) {
    result.missing = true;
    return result;
  }
  const OV = await loadOverrides(city.slug);
  const doc = JSON.parse(readFileSync(P.placesFile, 'utf8'));
  const places = doc.places ?? [];
  const existingKeys = new Set(places.map((p) => normKey(p.name)));
  const existingIds = new Set(places.map((p) => p.id));
  const promoteKeys = new Set((OV.promote ?? []).map(normKey));

  for (const s of [...rows].sort(byGate)) {
    const name = String(s.sample_place ?? s.place ?? s.key ?? '').trim();
    const key = normKey(name);
    if (!name || key.length < 2) {
      result.skipped.push({ name: name || '(blank)', reason: 'no usable name' });
      continue;
    }
    if (existingKeys.has(key) || existingIds.has(key)) {
      result.skipped.push({ name, reason: 'already in the dataset' });
      continue;
    }
    const lat = Number(s.lat);
    const lon = Number(s.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      result.skipped.push({ name, reason: 'no coordinates' });
      continue;
    }
    const users = Number(s.users ?? 0);
    let via = null;
    if (users >= 2) via = `users=${users}`;
    else if (promoteKeys.has(key)) via = 'override promote';
    else if (confirmOsm) {
      if (osmLookups > 0) await sleep(FETCH_RULES.pauseBetweenQueriesMs);
      osmLookups += 1;
      if (await osmConfirms(name, city)) via = 'OSM confirmed';
    }
    if (!via) {
      result.held.push({ name, users, listings: Number(s.listings ?? 0) });
      continue;
    }
    result.added.push({ name, lat, lon, users, via });
  }

  if (!result.added.length) return result;

  const withIds = assignPlaceIds(
    result.added.map(({ name, lat, lon }) => ({ name, lat, lon, source: 'user' })),
    places,
  );
  result.places = [...places, ...withIds]
    .map(cleanPlace)
    .sort((a, b) => a.name.localeCompare(b.name));

  if (dryRun) return result;

  const updatedAt = today();
  writeFileSync(
    P.placesFile,
    JSON.stringify(placesDoc(city, { updatedAt, places: result.places }), null, 2),
  );
  bumpManifest(P, city, { placeCount: result.places.length, updatedAt });
  result.wrote = true;
  return result;
}

const results = [];
for (const slug of [...byCity.keys()].sort()) {
  const { city, rows } = byCity.get(slug);
  results.push(await promoteCity(city, rows));
}

for (const r of results) {
  console.log(
    `\n${r.city.city}: signals=${r.total} added=${r.added.length} ` +
      `held=${r.held.length} skipped=${r.skipped.length}` +
      (r.missing ? '  [no places file — run fetch/transform/promote-city first]' : ''),
  );
  if (r.added.length) {
    console.log('--- added ---');
    for (const a of r.added) console.log(`  ${a.name}  (${a.via})`);
  }
  if (r.held.length) {
    console.log('--- held (users=1, not allowlisted) ---');
    for (const h of r.held) console.log(`  ${h.name}  (listings=${h.listings})`);
  }
  if (r.skipped.length) {
    console.log('--- skipped ---');
    for (const s of r.skipped) console.log(`  ${s.name} — ${s.reason}`);
  }
  if (r.wrote) console.log(`Wrote ${cityPaths(r.city).placesFile}: ${r.places.length} places`);
}
if (unknownCity.length) {
  console.log(`\n--- ${unknownCity.length} row(s) skipped: city not in tools/cities.json ---`);
  for (const u of unknownCity) console.log(`  ${u.name ?? '(blank)'} — city "${u.label}"`);
}

const addedTotal = results.reduce((n, r) => n + r.added.length, 0);
if (!addedTotal) {
  console.log('\nNothing to add — the dataset is unchanged.');
  process.exit(0);
}
if (dryRun) {
  const touched = results.filter((r) => r.added.length).length;
  console.log(`\n[dry-run] would update ${touched} city file(s).`);
  process.exit(0);
}
console.log('\nNext: review the diff, commit geo/, push databox.');

