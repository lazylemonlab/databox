// GENERIC promote — copy the reviewed transform into geo/ and bump manifests.
//   node tools/promote-city.mjs pune            write geo/ + manifests
//   node tools/promote-city.mjs pune --dry-run  preview only
//
// Input : _incoming/<slug>.transformed.json (from transform-city.mjs)
// Output: geo/countries/<CC>/cities/<slug>.places.json  (the Places Dataset)
//         manifest row (placesFile + placeCount)
// Never fetches. Review with inspect-city.mjs first.
//
// Places promoted by promote-places.mjs (source: "user") are carried over —
// an OSM re-run must never drop a place a user contributed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cityPaths, fail, resolveCity } from './lib/city.mjs';
import { bumpManifest } from './lib/manifest.mjs';
import { cleanPlace, placesDoc } from './lib/places.mjs';

const city = resolveCity();
const P = cityPaths(city);
const dryRun = process.argv.includes('--dry-run');

if (!existsSync(P.transformed)) {
  fail(`Missing ${P.transformed}\n Run first: node tools/transform-city.mjs ${city.slug}`);
}

const transformed = JSON.parse(readFileSync(P.transformed, 'utf8'));
const updatedAt = transformed.updatedAt;

const existing = existsSync(P.placesFile)
  ? JSON.parse(readFileSync(P.placesFile, 'utf8'))
  : { places: [] };
const pipelinePlaces = transformed.places ?? [];
const promoted = (existing.places ?? []).filter(
  (p) => p.source === 'user' && !pipelinePlaces.some((x) => x.id === p.id),
);
const places = [...pipelinePlaces, ...promoted]
  .map(cleanPlace)
  .sort((a, b) => a.name.localeCompare(b.name));

if (dryRun) {
  console.log(`\n[dry-run] would write ${P.placesFile}`);
  console.log(
    `  city: ${city.city}, places: ${places.length}, updatedAt: ${updatedAt}` +
      (promoted.length ? ` (${promoted.length} promoted kept)` : ''),
  );
  console.log(`  manifest: ${P.manifest}`);
  process.exit(0);
}

mkdirSync(P.placesFile.replace(/[\\/][^\\/]+$/, ''), { recursive: true });
writeFileSync(
  P.placesFile,
  JSON.stringify(placesDoc(city, { updatedAt, places }), null, 2),
);

bumpManifest(P, city, { placeCount: places.length, updatedAt });

console.log(`\nPromoted ${city.city}: ${places.length} places -> ${P.placesFile}`);
if (promoted.length) console.log(`Kept ${promoted.length} promoted (source: "user") place(s).`);
console.log(`Manifest updated: ${P.manifest}`);
