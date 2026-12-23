// Manifest rows, shared by every promote script (city pipeline + promotion).
// One row per city in geo/countries/<CC>/index.json, plus the country's
// updatedAt in geo/index.json (that one stays minified, like the file).
// A city publishes ONE file — its Places Dataset (`<slug>.places.json`) — so a
// row carries `placesFile` + `placeCount` and nothing else.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * Upsert this city's manifest row and bump the country row.
 * `patch` carries what the caller knows (placeCount / updatedAt); anything
 * omitted keeps the value already in the manifest.
 */
export function bumpManifest(P, city, patch) {
  const manifest = existsSync(P.manifest)
    ? JSON.parse(readFileSync(P.manifest, 'utf8'))
    : { schema: 1, country: city.country, updatedAt: patch.updatedAt, cities: [] };

  const relPlaces = `cities/${city.slug}.places.json`;
  manifest.cities = manifest.cities ?? [];
  // Match on the places file; `file` is the retired legacy key, kept in the
  // lookup only so an old manifest row is replaced instead of duplicated.
  const idx = manifest.cities.findIndex(
    (c) => c.placesFile === relPlaces || c.file === `cities/${city.slug}.json`,
  );
  const row = {
    city: city.city,
    state: city.state,
    placesFile: relPlaces,
    placeCount: idx >= 0 ? (manifest.cities[idx].placeCount ?? 0) : 0,
    ...patch,
  };
  if (idx >= 0) manifest.cities[idx] = row;
  else manifest.cities.push(row);
  manifest.cities.sort((a, b) => a.city.localeCompare(b.city));
  if (patch.updatedAt) manifest.updatedAt = patch.updatedAt;
  writeFileSync(P.manifest, JSON.stringify(manifest, null, 2));

  if (existsSync(P.rootIndex)) {
    const root = JSON.parse(readFileSync(P.rootIndex, 'utf8'));
    const rowIdx = (root.countries ?? []).findIndex((c) => c.code === city.country);
    if (rowIdx >= 0) {
      if (patch.updatedAt) root.countries[rowIdx].updatedAt = patch.updatedAt;
      writeFileSync(P.rootIndex, JSON.stringify(root));
    }
  }

  return row;
}
