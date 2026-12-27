/**
 * Parent assignment (v2 direction, section 6).
 *
 * Every non-major record gets a parent; the first rule that applies wins:
 *   1. the name rule (5.1): chowk/phata under its base, X Phase N under X
 *   2. place: a locality within 2 km that its own address names
 *   3. place: the nearest locality within 1 km
 *   4. address vote: among places within 600 m, the major locality their
 *      addresses or names mention most (>= 5 mentions, 30% share, within 5 km)
 *   5. the nearest major locality within 5 km
 *   6. the nearest major locality anywhere
 *
 * `a` for a locality is its major locality; for a place `locality, major`
 * (never repeating a name). Rule 6 writes the plain name: the app shows the
 * parent as a label, no "Near" prefix.
 */

import { GridIndex, haversineM } from './geo.js';
import { dedupeKey, fold } from './normalize.js';
import { matchNames } from './localities.js';

function pushMap(map, key, value) {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}

/**
 * Parse a record's `a` against the city's area names. Area names may contain
 * commas themselves (OSM has "Gorakhpur, Jabalpur"), so every split point is
 * tried: either the whole string is an area, or "<locality>, <major>" where
 * both sides are areas. Returns the parts, or null when nothing matches.
 *
 * @param {string} a
 * @param {Set<string>} areaNames  every area name of the city
 * @param {Set<string>|null} [majorNames]  names of the areas without `a`
 */
export function parseParent(a, areaNames, majorNames = null) {
  if (typeof a !== 'string' || a.length === 0) return null;
  const candidates = [];
  if (areaNames.has(a)) candidates.push([a]);
  for (let i = a.indexOf(', '); i !== -1; i = a.indexOf(', ', i + 1)) {
    const left = a.slice(0, i);
    const right = a.slice(i + 2);
    if (areaNames.has(left) && areaNames.has(right)) candidates.push([left, right]);
  }
  if (candidates.length === 0) return null;
  if (majorNames) {
    const withMajor = candidates.find((parts) => majorNames.has(parts[parts.length - 1]));
    if (withMajor) return withMajor;
  }
  return candidates[0];
}

/**
 * Assign `a` (and internal `majorRef`) to every area and place of one city.
 *
 * @param {{city:object, pipeline:object, majors:Array<object>, stats:object}} opts
 */
export function assignParents({ city, pipeline, majors, stats = {} }) {
  const cfg = pipeline.parents;
  const ctx = city.ctx;

  const majorGrid = new GridIndex(0.01);
  for (const m of majors) majorGrid.insert(m, m.lat, m.lon);
  const areaGrid = new GridIndex(0.01);
  for (const a of city.areas) areaGrid.insert(a, a.lat, a.lon);
  const placeGrid = new GridIndex(0.01);
  for (const p of city.places) placeGrid.insert(p, p.lat, p.lon);

  const areaByKey = new Map();
  const areaByName = new Map();
  for (const a of city.areas) {
    pushMap(areaByKey, dedupeKey(a.n, ctx), a);
    pushMap(areaByName, fold(a.n), a);
  }
  const majorByName = new Map();
  for (const m of majors) pushMap(majorByName, fold(m.n), m);

  const nearestOf = (list, lat, lon, maxDistM) => {
    let best = null;
    let bestD = maxDistM;
    for (const item of list ?? []) {
      const d = haversineM(lat, lon, item.lat, item.lon);
      if (d <= bestD) {
        bestD = d;
        best = item;
      }
    }
    return best;
  };
  const nearestArea = (name, rec) =>
    nearestOf(areaByKey.get(dedupeKey(name, ctx)), rec.lat, rec.lon, Infinity);

  // Per-place folded text and the major localities it mentions (cached once).
  for (const p of city.places) {
    const text = fold(p.addr ? `${p.n} ${p.addr}` : p.n);
    p.majorMentions = matchNames(text, majorByName);
  }

  const addressVote = (rec) => {
    const near = placeGrid.near(rec.lat, rec.lon, cfg.addressVoteRadiusM);
    if (near.length < cfg.addressVoteMinMentions) return null;
    const counts = new Map();
    for (const { item: p } of near) {
      for (const key of p.majorMentions ?? []) {
        const m = nearestOf(majorByName.get(key), rec.lat, rec.lon, cfg.addressVoteMaxDistanceM);
        if (!m) continue;
        counts.set(m, (counts.get(m) ?? 0) + 1);
      }
    }
    let best = null;
    let bestCount = 0;
    let bestDist = Infinity;
    for (const [m, count] of counts) {
      const d = haversineM(rec.lat, rec.lon, m.lat, m.lon);
      if (count > bestCount || (count === bestCount && d < bestDist)) {
        best = m;
        bestCount = count;
        bestDist = d;
      }
    }
    if (!best) return null;
    if (bestCount < cfg.addressVoteMinMentions) return null;
    if (bestCount / near.length < cfg.addressVoteMinShare) return null;
    return best;
  };

  const nearestMajor = (rec, maxDistM) => {
    const near = majorGrid.nearest(rec.lat, rec.lon, {
      maxDistM,
      maxRadiusDeg: Math.min(400, maxDistM / 111320 + 0.02),
    });
    return near ? near.item : null;
  };


  // ---- localities: name rule -> address vote -> nearest major -> any major --
  const resolveAreaMajor = (a, seen) => {
    if (a.major) return a;
    if (a.majorRef !== undefined) return a.majorRef;
    if (seen.has(a)) return null;
    seen.add(a);
    a.majorRef = null;
    let major = null;
    if (a.manualParent) {
      const base = nearestArea(a.manualParent, a);
      if (base && base !== a) major = resolveAreaMajor(base, seen);
    }
    if (!major) major = addressVote(a);
    if (!major) major = nearestMajor(a, cfg.nearestMajorRadiusM);
    if (!major) major = nearestMajor(a, Infinity);
    a.majorRef = major;
    return major;
  };

  for (const a of city.areas) {
    if (a.major) {
      a.a = undefined;
      continue;
    }
    const major = resolveAreaMajor(a, new Set());
    a.a = major ? major.n : undefined;
  }

  // ---- places: name rule -> address locality -> nearest locality -> vote -> nearest major
  const placeLocality = (p) => {
    if (p.manualParent) {
      const base = nearestArea(p.manualParent, p);
      if (base) return base;
    }
    if (p.addr) {
      let best = null;
      let bestD = cfg.placeLocalityRadiusM;
      for (const key of matchNames(fold(p.addr), areaByName)) {
        for (const a of areaByName.get(key) ?? []) {
          const d = haversineM(p.lat, p.lon, a.lat, a.lon);
          if (d <= bestD) {
            bestD = d;
            best = a;
          }
        }
      }
      if (best) return best;
    }
    const near = areaGrid.nearest(p.lat, p.lon, {
      maxDistM: cfg.placeNearestRadiusM,
      maxRadiusDeg: cfg.placeNearestRadiusM / 111320 + 0.02,
    });
    return near ? near.item : null;
  };

  let placeViaLocality = 0;
  let placeViaVote = 0;
  let placeViaNearest = 0;
  for (const p of city.places) {
    const loc = placeLocality(p);
    if (loc) {
      const major = loc.major ? loc.n : loc.a;
      p.a = major && major !== loc.n ? `${loc.n}, ${major}` : loc.n;
      placeViaLocality += 1;
      continue;
    }
    const voted = addressVote(p);
    if (voted) {
      p.a = voted.n;
      placeViaVote += 1;
      continue;
    }
    const near = nearestMajor(p, cfg.nearestMajorRadiusM) ?? nearestMajor(p, Infinity);
    if (near) {
      p.a = near.n;
      placeViaNearest += 1;
      continue;
    }
    p.a = city.bucket.displayName ?? city.bucket.n;
  }

  stats.placesViaLocality = (stats.placesViaLocality ?? 0) + placeViaLocality;
  stats.placesViaVote = (stats.placesViaVote ?? 0) + placeViaVote;
  stats.placesViaNearest = (stats.placesViaNearest ?? 0) + placeViaNearest;
  stats.areasWithMajor =
    (stats.areasWithMajor ?? 0) + city.areas.filter((a) => !a.major && a.a).length;
}
