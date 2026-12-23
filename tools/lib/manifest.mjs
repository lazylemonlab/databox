// Manifest rows, shared by every promote script (city pipeline + promotion).
// One row per city in geo/countries/<CC>/index.json, plus the country's
// updatedAt in geo/index.json (that one stays minified, like the file).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * Upsert this city's manifest row and bump the country row.
 * `patch` carries what the caller knows (areaCount / placeCount / updatedAt);
 * anything omitted keeps the value already in the manifest.
 */
export function bumpManifest(P, city, patch) {
  const manifest = existsSync(P.manifest)
    ? JSON.parse(readFileSync(P.manifest, 'utf8'))
    : { schema: 1, country: city.country, updatedAt: patch.updatedAt, cities: [] };

  const relFile = `cities/${city.slug}.json`;
  manifest.cities = manifest.cities ?? [];
  const idx = manifest.cities.findIndex((c) => c.file === relFile);
  const row = {
    city: city.city,
    state: city.state,
    file: relFile,
    placesFile: `cities/${city.slug}.places.json`,
    areaCount: 0,
    placeCount: 0,
    ...(idx >= 0 ? manifest.cities[idx] : {}),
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
