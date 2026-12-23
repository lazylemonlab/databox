// GENERIC promote — copy the reviewed transform into geo/ and bump manifests.
//   node tools/promote-city.mjs pune            write geo/ + manifests
//   node tools/promote-city.mjs pune --dry-run  preview only
//
// Input : _incoming/<slug>.transformed.json (from transform-city.mjs)
// Output: geo/countries/<CC>/cities/<slug>.json          (areas, legacy file)
//         geo/countries/<CC>/cities/<slug>.places.json   (Places Dataset)
//         manifest rows (areaCount + placeCount)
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

// The areas file stays exactly what it was (schema 1); places live in their own
// file from here on.
const geo = {
  schema: transformed.schema,
  country: transformed.country,
  city: transformed.city,
  state: transformed.state,
  updatedAt: transformed.updatedAt,
  source: transformed.source,
  areaCount: transformed.areas?.length ?? 0,
  areas: transformed.areas ?? [],
};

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
  console.log(`\n[dry-run] would write ${P.geoFile}`);
  console.log(`  city: ${geo.city}, areas: ${geo.areaCount}, updatedAt: ${geo.updatedAt}`);
  console.log(`[dry-run] would write ${P.placesFile}`);
  console.log(
    `  places: ${places.length}` +
      (promoted.length ? ` (${promoted.length} promoted kept)` : ''),
  );
  console.log(`  manifest: ${P.manifest}`);
  process.exit(0);
}

mkdirSync(P.geoFile.replace(/[\\/][^\\/]+$/, ''), { recursive: true });
writeFileSync(P.geoFile, JSON.stringify(geo, null, 2));
writeFileSync(P.placesFile, JSON.stringify(placesDoc(city, { updatedAt: geo.updatedAt, places }), null, 2));

bumpManifest(P, city, {
  areaCount: geo.areaCount,
  placeCount: places.length,
  updatedAt: geo.updatedAt,
});

console.log(`\nPromoted ${city.city}: ${geo.areaCount} areas -> ${P.geoFile}`);
console.log(
  `Places: ${places.length} -> ${P.placesFile}` +
    (promoted.length ? ` (${promoted.length} promoted kept)` : ''),
);
console.log(`Manifest updated: ${P.manifest}`);
