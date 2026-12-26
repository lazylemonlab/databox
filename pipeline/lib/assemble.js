/**
 * Turns raw extracted features into publishable records:
 *   canonical bucket -> canonical name -> dedupe -> parent area -> record
 *
 * Output record shape (compact on purpose, it ships to mobile clients):
 *   area  { "k":"a", "n":"Wakad", "c":"pune", "g":[18.59831,73.76231], "t":"place=suburb" }
 *   place { "k":"p", "n":"Shri Residency", "c":"pune", "a":"Wakad", "g":[...], "t":"building=apartments" }
 */

import { GridIndex, haversineM, round5 } from './geo.js';
import { canonicalName, collapseSpace, dedupeKey, makeAliasContext } from './normalize.js';

export const DEDUPE_RADIUS_M = 300;
export const CROSS_TYPE_DEDUPE_RADIUS_M = 1000;
export const PARENT_RADIUS_M = 5000;

/**
 * Clean an addr:suburb / addr:neighbourhood value for use as an area name.
 * Takes the first value of a `;` list and rejects junk that would pollute the
 * area list. Returns null when the value should not be trusted.
 */
function cleanAreaName(raw) {
  if (!raw) return null;
  const first = String(raw).split(';')[0];
  const name = collapseSpace(first);
  if (name.length < 3 || name.length > 60) return null;
  if (!/[A-Za-z]/.test(name)) return null;
  return name;
}

function newStats() {
  return {
    droppedOutsideBucket: 0,
    droppedOtherCity: 0,
    droppedNoName: 0,
    dedupedAreas: 0,
    dedupedPlaces: 0,
    parentFromManual: 0,
    parentFromTag: 0,
    parentFromNearest5k: 0,
    parentFromNearestCity: 0,
    parentFromCityFallback: 0,
    areasKept: 0,
    areasSynthesized: 0,
    placesKept: 0,
    manualAreas: 0,
    manualPlaces: 0,
  };
}

function sortForDedupe(a, b) {
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  if (a.rich !== b.rich) return b.rich - a.rich;
  if (a.polygon !== b.polygon) return b.polygon - a.polygon;
  if (a.n !== b.n) return a.n < b.n ? -1 : 1;
  if (a.lat !== b.lat) return a.lat - b.lat;
  return a.lon - b.lon;
}

/**
 * Same normalised name + same kind collapses to one record, keeping the one
 * with the richer tags (manual overrides and polygon centroids get a bonus).
 * Two records with the same name but different source types (e.g. a society
 * mapped both as landuse=residential and as building=apartments) are merged
 * over a wider radius, because they are almost always the same place.
 */
function dedupe(records) {
  records.sort(sortForDedupe);
  const byKey = new Map();
  const kept = [];
  let dropped = 0;
  for (const rec of records) {
    let list = byKey.get(rec.key);
    if (!list) {
      list = [];
      byKey.set(rec.key, list);
    }
    let dup = false;
    for (let i = 0; i < list.length; i += 1) {
      const other = list[i];
      const radius = rec.type === other.type ? DEDUPE_RADIUS_M : CROSS_TYPE_DEDUPE_RADIUS_M;
      if (haversineM(rec.lat, rec.lon, other.lat, other.lon) <= radius) {
        dup = true;
        break;
      }
    }
    if (dup) {
      dropped += 1;
      continue;
    }
    list.push(rec);
    kept.push(rec);
  }
  return { kept, dropped };
}

/** The candidate closest to `p` (used when several areas share a name). */
function nearestRecord(matches, p) {
  let best = matches[0];
  let bestD = haversineM(p.lat, p.lon, best.lat, best.lon);
  for (let i = 1; i < matches.length; i += 1) {
    const d = haversineM(p.lat, p.lon, matches[i].lat, matches[i].lon);
    if (d < bestD) {
      bestD = d;
      best = matches[i];
    }
  }
  return best;
}

/**
 * @param {object} opts
 * @param {Array<object>} opts.features   output of extractFeatures()
 * @param {object} opts.config            output of loadConfig()
 * @param {string|null} [opts.cityFilter] build a single bucket (local testing)
 */
export function assemble({ features, config, cityFilter = null, log = null }) {
  const stats = newStats();
  const aliasContexts = new Map();
  const ctxFor = (cityId) => {
    let ctx = aliasContexts.get(cityId);
    if (!ctx) {
      ctx = makeAliasContext(config.aliases, cityId);
      aliasContexts.set(cityId, ctx);
    }
    return ctx;
  };

  /** @type {Map<string, {bucket:object, ctx:object, areas:Array, places:Array}>} */
  const cities = new Map();
  const getCity = (bucket) => {
    let city = cities.get(bucket.id);
    if (!city) {
      city = {
        bucket,
        ctx: ctxFor(bucket.id),
        areas: [],
        places: [],
        areaByKey: new Map(),
        pendingAreas: new Map(),
      };
      cities.set(bucket.id, city);
    }
    return city;
  };

  // ---- Phase 1: bucket assignment + canonical naming -----------------------
  for (const f of features) {
    const bucket = config.findBucket(f.lat, f.lon);
    if (!bucket) {
      stats.droppedOutsideBucket += 1;
      continue;
    }
    if (cityFilter && bucket.id !== cityFilter) {
      stats.droppedOtherCity += 1;
      continue;
    }
    const city = getCity(bucket);
    const name = canonicalName(f.name, city.ctx);
    if (!name) {
      stats.droppedNoName += 1;
      continue;
    }
    const rec = {
      k: f.k,
      n: name,
      key: dedupeKey(name, city.ctx),
      type: f.type,
      rich: f.rich ?? 0,
      polygon: f.polygon ? 1 : 0,
      lat: round5(f.lat),
      lon: round5(f.lon),
      addrSuburb: f.addrSuburb ? canonicalName(f.addrSuburb, city.ctx) : null,
      addrNeigh: f.addrNeigh ? canonicalName(f.addrNeigh, city.ctx) : null,
    };
    if (f.k === 'a') city.areas.push(rec);
    else city.places.push(rec);
  }

  // ---- Phase 1b: manual records from config/cities/<id>.json ----------------
  for (const bucket of config.buckets) {
    const ov = config.cityOverrides?.get(bucket.id);
    if (!ov) continue;
    const addAreas = ov.addAreas ?? [];
    const addPlaces = ov.addPlaces ?? [];
    if (addAreas.length === 0 && addPlaces.length === 0) continue;
    if (cityFilter && bucket.id !== cityFilter) continue;
    const city = getCity(bucket);
    for (const a of addAreas) {
      const name = canonicalName(a.n, city.ctx);
      city.areas.push({
        k: 'a',
        n: name,
        key: dedupeKey(name, city.ctx),
        type: a.t ?? 'manual',
        rich: 1000,
        polygon: 1,
        lat: round5(a.lat),
        lon: round5(a.lon),
      });
      stats.manualAreas += 1;
    }
    for (const p of addPlaces) {
      const name = canonicalName(p.n, city.ctx);
      city.places.push({
        k: 'p',
        n: name,
        key: dedupeKey(name, city.ctx),
        type: p.t ?? 'manual',
        rich: 1000,
        polygon: 1,
        lat: round5(p.lat),
        lon: round5(p.lon),
        addrSuburb: null,
        addrNeigh: null,
        manualParent: p.a ? canonicalName(p.a, city.ctx) : null,
      });
      stats.manualPlaces += 1;
    }
  }

  // ---- Phase 2: dedupe inside every bucket ---------------------------------
  for (const city of cities.values()) {
    const areas = dedupe(city.areas);
    const places = dedupe(city.places);
    city.areas = areas.kept;
    city.places = places.kept;
    stats.dedupedAreas += areas.dropped;
    stats.dedupedPlaces += places.dropped;
    city.grid = new GridIndex(0.02);
    for (const a of city.areas) {
      city.grid.insert(a, a.lat, a.lon);
      let list = city.areaByKey.get(a.key);
      if (!list) {
        list = [];
        city.areaByKey.set(a.key, list);
      }
      list.push(a);
    }
  }

  // ---- Phase 3: global area index for the 5 km rule ------------------------
  const globalGrid = new GridIndex(0.05);
  for (const city of cities.values()) {
    for (const a of city.areas) globalGrid.insert({ name: a.n, cityId: city.bucket.id }, a.lat, a.lon);
  }

  // ---- Phase 4: parent area + record emission -----------------------------
  const out = [];
  for (const city of cities.values()) {
    const cityId = city.bucket.id;

    for (const a of city.areas) {
      out.push({ k: 'a', n: a.n, c: cityId, g: [a.lat, a.lon], t: a.type });
    }
    stats.areasKept += city.areas.length;

    for (const p of city.places) {
      let parent = null;
      let via = null;

      // 0) explicit parent from config/cities/<id>.json addPlaces
      if (p.manualParent) {
        const key = dedupeKey(p.manualParent, city.ctx);
        const matches = city.areaByKey.get(key);
        if (matches && matches.length > 0) {
          parent = nearestRecord(matches, p).n;
        } else if (p.manualParent === city.bucket.displayName) {
          parent = city.bucket.displayName;
        } else {
          throw new Error(
            `config/cities/${cityId}.json: place "${p.n}" names parent area "${p.manualParent}", ` +
              `which is not an area in bucket "${cityId}" ` +
              `(add it under addAreas, or use the bucket display name "${city.bucket.displayName}")`,
          );
        }
        via = 'manual';
      }

      // 1) explicit addr:suburb / addr:neighbourhood tag
      const tagName = cleanAreaName(p.addrSuburb) ?? cleanAreaName(p.addrNeigh);
      if (!parent && tagName) {
        const key = dedupeKey(tagName, city.ctx);
        const matches = city.areaByKey.get(key);
        if (matches && matches.length > 0) {
          parent = nearestRecord(matches, p).n;
        } else {
          // The tag names a real locality that simply is not mapped as a
          // place=* feature. Keep the name and synthesize the area record
          // below (centroid of the places that point at it) so the
          // "every parent area exists" invariant still holds.
          let pending = city.pendingAreas.get(key);
          if (!pending) {
            pending = {
              n: tagName,
              type: p.addrSuburb ? 'addr:suburb' : 'addr:neighbourhood',
              latSum: 0,
              lonSum: 0,
              count: 0,
            };
            city.pendingAreas.set(key, pending);
          }
          pending.latSum += p.lat;
          pending.lonSum += p.lon;
          pending.count += 1;
          parent = pending.n;
        }
        via = 'tag';
      }

      // 2) nearest area point within 5 km (any bucket)
      if (!parent) {
        const near = globalGrid.nearest(p.lat, p.lon, {
          maxDistM: PARENT_RADIUS_M,
          maxRadiusDeg: PARENT_RADIUS_M / 111320 + 0.05,
        });
        if (near) {
          parent = near.item.name;
          via = 'nearest5k';
        }
      }

      // 3) nearest area point inside the same canonical bucket
      if (!parent) {
        const nearCity = city.grid.nearest(p.lat, p.lon, { maxDistM: Infinity, maxRadiusDeg: 400 });
        if (nearCity) {
          parent = nearCity.item.n;
          via = 'nearestCity';
        }
      }

      // 4) bucket has no areas at all: use the bucket display name so the
      //    "every place carries a parent area" invariant always holds.
      if (!parent) {
        parent = city.bucket.displayName ?? city.bucket.n;
        via = 'cityFallback';
      }

      if (via === 'manual') stats.parentFromManual += 1;
      else if (via === 'tag') stats.parentFromTag += 1;
      else if (via === 'nearest5k') stats.parentFromNearest5k += 1;
      else if (via === 'nearestCity') stats.parentFromNearestCity += 1;
      else stats.parentFromCityFallback += 1;

      out.push({ k: 'p', n: p.n, c: cityId, a: parent, g: [p.lat, p.lon], t: p.type });
    }
    stats.placesKept += city.places.length;

    // Areas synthesized from addr:suburb / addr:neighbourhood tags that named
    // a locality with no mapped place=* feature. Their position is the
    // centroid of the places that reference them.
    for (const pending of city.pendingAreas.values()) {
      out.push({
        k: 'a',
        n: pending.n,
        c: cityId,
        g: [round5(pending.latSum / pending.count), round5(pending.lonSum / pending.count)],
        t: pending.type,
      });
      stats.areasKept += 1;
      stats.areasSynthesized += 1;
    }
  }

  log?.info(
    `assembled ${stats.areasKept} areas + ${stats.placesKept} places in ${cities.size} buckets ` +
      `(deduped ${stats.dedupedAreas} areas, ${stats.dedupedPlaces} places; ` +
      `manual ${stats.manualAreas} areas + ${stats.manualPlaces} places)`,
  );

  return { records: out, stats, cityIds: [...cities.keys()].sort() };
}
