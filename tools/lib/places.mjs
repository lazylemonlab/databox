// Places Dataset ids (geo/countries/<CC>/cities/<slug>.places.json).
// One place = one entry = one id. The id is the place's identity in
// `listings.place_id`, so it must never move once published:
//   - an existing place keeps the id it already had (matched by name);
//   - a name collision gets the next free -2, -3 … suffix, handed out in
//     sorted (name, lat, lon) order so the result is deterministic.
// Published ids are never renumbered, even for places that disappeared: the
// suffix stays reserved so a later re-add cannot steal it.
import { normKey, placeSlug } from './names.mjs';

const byNameThenPoint = (a, b) =>
  a.name.localeCompare(b.name) ||
  (a.lat ?? 0) - (b.lat ?? 0) ||
  (a.lon ?? 0) - (b.lon ?? 0);

/**
 * Give every entry a stable `id`.
 * @param {Array<{name: string, lat?: number|null, lon?: number|null}>} entries
 * @param {Array<{id: string, name: string}>} existingPlaces previously published list
 */
export function assignPlaceIds(entries, existingPlaces = []) {
  const idsByName = new Map();
  const used = new Set();
  for (const p of existingPlaces ?? []) {
    if (!p?.id) continue;
    used.add(p.id);
    const k = normKey(p.name ?? '');
    if (!idsByName.has(k)) idsByName.set(k, []);
    idsByName.get(k).push(p.id);
  }

  const out = [...entries].sort(byNameThenPoint).map((entry) => ({ ...entry, id: null }));
  const assigned = new Set();

  // 1. Keep the id a place already had — a re-run never renumbers.
  for (const entry of out) {
    const ids = idsByName.get(normKey(entry.name));
    while (ids?.length) {
      const id = ids.shift();
      if (assigned.has(id)) continue;
      entry.id = id;
      assigned.add(id);
      break;
    }
  }

  // 2. New places: slug of the name, next free suffix on a collision.
  for (const entry of out) {
    if (entry.id) continue;
    const base = placeSlug(entry.name) || 'place';
    let id = base;
    for (let n = 2; used.has(id) || assigned.has(id); n += 1) id = `${base}-${n}`;
    entry.id = id;
    assigned.add(id);
  }

  return out;
}

/** Published places document (the file shape, no `places` array). */
export function placesDoc(city, { updatedAt, places }) {
  return {
    schema: 1,
    country: { code: city.country, name: city.countryName },
    city: city.city,
    state: city.state,
    updatedAt,
    placeCount: places.length,
    places,
  };
}

/** Strip a place entry down to the published fields, in a stable key order. */
export function cleanPlace({ id, name, lat, lon, source }) {
  return { id, name, lat, lon, source: source === 'user' ? 'user' : 'osm' };
}
