// GENERIC promote — copy the reviewed transform into geo/ and bump manifests.
//   node tools/promote-city.mjs pune            write geo/ + manifests
//   node tools/promote-city.mjs pune --dry-run  preview only
//
// Input : _incoming/<slug>.transformed.json (from transform-city.mjs)
// Output: geo/countries/<CC>/cities/<slug>.json + manifest rows
// Never fetches. Review with inspect-city.mjs first.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cityPaths, fail, resolveCity } from './lib/city.mjs';

const city = resolveCity();
const P = cityPaths(city);
const dryRun = process.argv.includes('--dry-run');

if (!existsSync(P.transformed)) {
  fail(`Missing ${P.transformed}\n Run first: node tools/transform-city.mjs ${city.slug}`);
}

const transformed = JSON.parse(readFileSync(P.transformed, 'utf8'));
// squareCandidates is review-only scratch; it never belongs in the published file.
const { squareCandidates, ...geo } = transformed;
geo.areaCount = geo.areas?.length ?? 0;

if (dryRun) {
  console.log(`\n[dry-run] would write ${P.geoFile}`);
  console.log(`  city: ${geo.city}, areas: ${geo.areaCount}, updatedAt: ${geo.updatedAt}`);
  console.log(`  manifest: ${P.manifest}`);
  process.exit(0);
}

mkdirSync(P.geoFile.replace(/[\\/][^\\/]+$/, ''), { recursive: true });
writeFileSync(P.geoFile, JSON.stringify(geo, null, 2));

// Manifest row: update the existing entry or append a new one, keep cities A-Z.
const manifest = existsSync(P.manifest)
  ? JSON.parse(readFileSync(P.manifest, 'utf8'))
  : { schema: 1, country: city.country, updatedAt: geo.updatedAt, cities: [] };
const relFile = `cities/${city.slug}.json`;
const row = {
  city: city.city,
  state: city.state,
  file: relFile,
  areaCount: geo.areaCount,
  updatedAt: geo.updatedAt,
};
manifest.cities = manifest.cities ?? [];
const idx = manifest.cities.findIndex((c) => c.file === relFile);
if (idx >= 0) manifest.cities[idx] = row;
else manifest.cities.push(row);
manifest.cities.sort((a, b) => a.city.localeCompare(b.city));
manifest.updatedAt = geo.updatedAt;
writeFileSync(P.manifest, JSON.stringify(manifest, null, 2));

// Country root index: bump the country's updatedAt (kept minified like the file).
if (existsSync(P.rootIndex)) {
  const root = JSON.parse(readFileSync(P.rootIndex, 'utf8'));
  const rowIdx = (root.countries ?? []).findIndex((c) => c.code === city.country);
  if (rowIdx >= 0) {
    root.countries[rowIdx].updatedAt = geo.updatedAt;
    writeFileSync(P.rootIndex, JSON.stringify(root));
  }
}

console.log(`\nPromoted ${city.city}: ${geo.areaCount} areas -> ${P.geoFile}`);
console.log(`Manifest updated: ${P.manifest}`);
