// Fill missing coordinates for a hand-curated city file.
//   node tools/geocode-areas.mjs ahmedabad            write coords
//   node tools/geocode-areas.mjs ahmedabad --dry-run  preview
//
// One Overpass query per city: every area name without coordinates is matched
// against OSM names in the city bbox (`out center`). Existing names are never
// changed — only lat/lon are added. Names OSM does not know stay null.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { FETCH_RULES } from './lib/geo-rules.mjs';
import { cityPaths, fail, resolveCity, sleep, today } from './lib/city.mjs';

const city = resolveCity();
const P = cityPaths(city);
const dryRun = process.argv.includes('--dry-run');

if (!existsSync(P.geoFile)) fail(`Missing ${P.geoFile} — run the fetch/transform/promote flow instead.`);

const geo = JSON.parse(readFileSync(P.geoFile, 'utf8'));
const areas = geo.areas ?? [];
const missing = areas.filter((a) => !Number.isFinite(a.lat) || !Number.isFinite(a.lon));
if (!missing.length) {
  console.log(`${city.city}: all ${areas.length} areas already have coordinates.`);
  process.exit(0);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pattern = `^(${missing.map((a) => escapeRe(a.name)).join('|')})$`;
const query = `[out:json][timeout:${FETCH_RULES.timeoutS}];(nwr["name"~"${pattern}",i](${city.bbox}););out center tags;`;
const urls = FETCH_RULES.mirrors.map((m) => `${m}?data=${encodeURIComponent(query)}`);

let elements = null;
for (const url of urls) {
  try {
    console.log(`GET [geocode] ${new URL(url).host} ...`);
    const res = await fetch(url, {
      headers: { 'User-Agent': 'databox-geo-fetch (one-shot, low volume)' },
    });
    if (res.status === 429 || res.status === 504 || !res.ok) {
      console.log(`  -> HTTP ${res.status}, next mirror...`);
      continue;
    }
    const json = await res.json();
    elements = json.elements ?? [];
    console.log(`  -> OK, ${elements.length} elements`);
    break;
  } catch (e) {
    console.log(`  -> failed (${e.message}), next mirror...`);
  }
}
if (!elements) fail('No Overpass mirror answered. Try again later.');

const round6 = (v) => Math.round(v * 1e6) / 1e6;
const sums = new Map(); // lowercased name -> { latSum, lonSum, n }
for (const el of elements) {
  const name = (el.tags?.['name:en'] ?? el.tags?.name ?? '').trim().toLowerCase();
  if (!name) continue;
  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
  const s = sums.get(name) ?? { latSum: 0, lonSum: 0, n: 0 };
  s.latSum += lat;
  s.lonSum += lon;
  s.n += 1;
  sums.set(name, s);
}

let filled = 0;
for (const a of missing) {
  const s = sums.get(a.name.trim().toLowerCase());
  if (!s) continue;
  a.lat = round6(s.latSum / s.n);
  a.lon = round6(s.lonSum / s.n);
  filled += 1;
}

// Fallback: Nominatim (the OSM geocoder) for names the exact Overpass match
// missed. Low volume only (1 req/s), and results outside the city bbox are
// discarded so a same-named place elsewhere can never leak in. The bbox gets a
// small margin because metro edges (e.g. Kolkata's New Town) sit just outside.
const BBOX_MARGIN = 0.05;
const [south, west, north, east] = city.bbox.split(',').map(Number);
const inBbox = (lat, lon) =>
  lat >= south - BBOX_MARGIN &&
  lat <= north + BBOX_MARGIN &&
  lon >= west - BBOX_MARGIN &&
  lon <= east + BBOX_MARGIN;
for (const a of missing) {
  if (Number.isFinite(a.lat)) continue;
  const url =
    'https://nominatim.openstreetmap.org/search?format=json&limit=3&q=' +
    encodeURIComponent(`${a.name}, ${city.city}, ${city.countryName}`);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'databox-geo-fetch (one-shot, low volume)' },
    });
    if (res.ok) {
      const hits = await res.json();
      const pts = (hits ?? [])
        .map((h) => ({ lat: Number(h.lat), lon: Number(h.lon) }))
        .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon) && inBbox(p.lat, p.lon));
      if (pts.length) {
        a.lat = round6(pts.reduce((s, p) => s + p.lat, 0) / pts.length);
        a.lon = round6(pts.reduce((s, p) => s + p.lon, 0) / pts.length);
        filled += 1;
      }
    }
  } catch {
    // leave it null; a human can fill it in the geo file
  }
  await sleep(1100);
}

const unresolved = missing.filter((a) => !Number.isFinite(a.lat)).map((a) => a.name);

if (dryRun) {
  for (const a of missing) console.log(`  ${a.name} -> ${a.lat ?? 'null'}, ${a.lon ?? 'null'}`);
  console.log(
    `\n[dry-run] ${city.city}: would fill ${filled}, unresolved ${unresolved.length}` +
      `${unresolved.length ? ` (${unresolved.join(' | ')})` : ''}`,
  );
  process.exit(0);
}

geo.updatedAt = today();
writeFileSync(P.geoFile, JSON.stringify(geo, null, 2));

// Keep the manifest row in step (areaCount + updatedAt).
if (existsSync(P.manifest)) {
  const manifest = JSON.parse(readFileSync(P.manifest, 'utf8'));
  const relFile = `cities/${city.slug}.json`;
  const row = (manifest.cities ?? []).find((c) => c.file === relFile);
  if (row) {
    row.areaCount = areas.length;
    row.updatedAt = geo.updatedAt;
    manifest.updatedAt = geo.updatedAt;
    writeFileSync(P.manifest, JSON.stringify(manifest, null, 2));
  }
}

console.log(`\n${city.city}: filled ${filled}/${missing.length} missing coordinates.`);
if (unresolved.length) console.log(`Unresolved (left null): ${unresolved.join(' | ')}`);
