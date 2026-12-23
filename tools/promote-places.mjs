// PROMOTION — fold production listing signals into the Places Dataset.
//   node tools/promote-places.mjs pune --signals _incoming/pune.place-signals.json --dry-run
//   node tools/promote-places.mjs pune --signals _incoming/pune.place-signals.json
//   node tools/promote-places.mjs pune --signals ... --osm    (also OSM-confirm)
//
// Input : the grouped `place_id IS NULL` aggregate exported from PROD
//         (PLAN-geo-place-search.md §S5), saved as _incoming/<slug>.place-signals.json
//         (that default is used when --signals is omitted)
// Output: geo/countries/<CC>/cities/<slug>.places.json + manifest placeCount
//
// Gate (D9): a contributed place enters the dataset when
//   users >= 2  OR  its normalized name is listed in tools/overrides/<slug>.mjs
//   `promote: [...]`  OR  --osm confirms an exact OSM name inside the bbox.
// Everything else is held (printed, not written). Idempotent: a name or id
// already in the dataset is skipped, so a re-run never adds a place twice.
// Manual / operator-run on purpose (D13) — no cron, no automation.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { FETCH_RULES } from './lib/geo-rules.mjs';
import { normKey } from './lib/names.mjs';
import { assignPlaceIds, cleanPlace, placesDoc } from './lib/places.mjs';
import { bumpManifest } from './lib/manifest.mjs';
import { cityPaths, fail, loadOverrides, resolveCity, sleep, today } from './lib/city.mjs';

const city = resolveCity();
const P = cityPaths(city);
const OV = await loadOverrides(city.slug);
const dryRun = process.argv.includes('--dry-run');
const confirmOsm = process.argv.includes('--osm');

const signalsIdx = process.argv.indexOf('--signals');
const signalsFile = signalsIdx > -1 ? process.argv[signalsIdx + 1] : P.signals;
if (!signalsFile || !existsSync(signalsFile)) {
  fail(
    `Missing signals file${signalsFile ? `: ${signalsFile}` : ''}\n` +
      ` Export the aggregate from PROD first (PLAN §S5) and save it there.`,
  );
}
if (!existsSync(P.placesFile)) {
  fail(
    `Missing ${P.placesFile}\n` +
      ` Build the dataset first: node tools/fetch-city.mjs ${city.slug}` +
      ` && node tools/transform-city.mjs ${city.slug} && node tools/promote-city.mjs ${city.slug}`,
  );
}

const rawSignals = JSON.parse(readFileSync(signalsFile, 'utf8'));
const signals = Array.isArray(rawSignals)
  ? rawSignals
  : (rawSignals.rows ?? rawSignals.signals ?? []);
if (!signals.length) fail(`No signals in ${signalsFile}`);

const doc = JSON.parse(readFileSync(P.placesFile, 'utf8'));
const places = doc.places ?? [];
const existingKeys = new Set(places.map((p) => normKey(p.name)));
const existingIds = new Set(places.map((p) => p.id));
const promoteKeys = new Set((OV.promote ?? []).map(normKey));

/** Exact (case-insensitive) OSM name match inside the city bbox. */
async function osmConfirms(name) {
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

const added = [];
const held = [];
const skipped = [];
let osmLookups = 0;

const ordered = [...signals].sort(
  (a, b) =>
    Number(b.users ?? 0) - Number(a.users ?? 0) ||
    Number(b.listings ?? 0) - Number(a.listings ?? 0) ||
    String(a.key ?? '').localeCompare(String(b.key ?? '')),
);

for (const s of ordered) {
  const name = String(s.sample_place ?? s.place ?? s.key ?? '').trim();
  const key = normKey(name);
  if (!name || key.length < 2) {
    skipped.push({ name: name || '(blank)', reason: 'no usable name' });
    continue;
  }
  if (existingKeys.has(key) || existingIds.has(key)) {
    skipped.push({ name, reason: 'already in the dataset' });
    continue;
  }
  const lat = Number(s.lat);
  const lon = Number(s.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    skipped.push({ name, reason: 'no coordinates' });
    continue;
  }
  const users = Number(s.users ?? 0);
  let via = null;
  if (users >= 2) via = `users=${users}`;
  else if (promoteKeys.has(key)) via = 'override promote';
  else if (confirmOsm) {
    if (osmLookups > 0) await sleep(FETCH_RULES.pauseBetweenQueriesMs);
    osmLookups += 1;
    if (await osmConfirms(name)) via = 'OSM confirmed';
  }
  if (!via) {
    held.push({ name, users, listings: Number(s.listings ?? 0) });
    continue;
  }
  added.push({ name, lat, lon, users, via });
}

const withIds = assignPlaceIds(
  added.map(({ name, lat, lon }) => ({ name, lat, lon, source: 'user' })),
  places,
);
const nextPlaces = [...places, ...withIds]
  .map(cleanPlace)
  .sort((a, b) => a.name.localeCompare(b.name));

console.log(
  `\n${city.city}: signals=${signals.length} added=${added.length} held=${held.length} skipped=${skipped.length}`,
);
if (added.length) {
  console.log('--- added ---');
  for (const a of added) console.log(`  ${a.name}  (${a.via})`);
}
if (held.length) {
  console.log('--- held (users=1, not allowlisted) ---');
  for (const h of held) console.log(`  ${h.name}  (listings=${h.listings})`);
}
if (skipped.length) {
  console.log('--- skipped ---');
  for (const s of skipped) console.log(`  ${s.name} — ${s.reason}`);
}

if (!added.length) {
  console.log('\nNothing to add — the dataset is unchanged.');
  process.exit(0);
}
if (dryRun) {
  console.log(`\n[dry-run] would write ${P.placesFile} (${nextPlaces.length} places)`);
  process.exit(0);
}

const updatedAt = today();
writeFileSync(
  P.placesFile,
  JSON.stringify(placesDoc(city, { updatedAt, places: nextPlaces }), null, 2),
);
bumpManifest(P, city, { placeCount: nextPlaces.length, updatedAt });

console.log(`\nWrote ${P.placesFile}: ${nextPlaces.length} places (+${added.length})`);
console.log(`Manifest updated: ${P.manifest}`);
console.log('\nNext: review the diff, commit geo/, push databox.');

