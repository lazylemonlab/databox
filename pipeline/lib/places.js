/**
 * Place filtering and scoring (v2 direction, section 7).
 *
 * With Overture off a place is kept when it matches a keep class
 * (`config/places.json`), or `places.nearMentionsKeep` addresses say
 * "near <name>", or its name carries a brand (`config/brands.json`), or its
 * polygon is at least `places.largePolygonM2` (farmland excluded).
 *
 *   s = classScore * class weight + bothSources (0 without Overture)
 *       + nearMentionsScore * L(near mentions) + largePolygonScore
 *       + wikidataScore + confidenceScore (0 without Overture)
 *
 * Areas are never filtered here (section 7: every area with a place tag or a
 * mined candidacy stays).
 */

import { fold } from './normalize.js';

const MAX_PHRASE_WORDS = 6;

/** Compile the class table once per build. */
export function prepareClasses(placesConfig) {
  const out = [];
  for (const [name, cls] of Object.entries(placesConfig?.classes ?? {})) {
    out.push({
      name,
      weight: cls.weight ?? 1,
      types: new Set(cls.types ?? []),
      regex: cls.nameMatches ? new RegExp(cls.nameMatches, 'i') : null,
    });
  }
  return out;
}

/** The first class a place matches, or null. */
export function classOf(rec, classes) {
  const type = String(rec.type ?? '');
  const name = String(rec.n ?? '');
  for (const cls of classes) {
    if (cls.types.has(type)) return cls;
    if (cls.regex && cls.regex.test(name)) return cls;
  }
  return null;
}

/**
 * Count, for every place, how many addresses say "near <name>" (whole words,
 * longest name first). Returns Map<place, count>.
 */
export function countNearMentions(places) {
  const byName = new Map();
  for (const p of places) {
    const key = fold(p.n);
    if (!key) continue;
    let list = byName.get(key);
    if (!list) {
      list = [];
      byName.set(key, list);
    }
    list.push(p);
  }
  const counts = new Map();
  for (const p of places) {
    if (!p.addr) continue;
    const words = fold(p.addr).split(' ').filter(Boolean);
    const seen = new Set();
    for (let i = 0; i < words.length; i += 1) {
      if (words[i] !== 'near') continue;
      for (let j = Math.min(words.length, i + 1 + MAX_PHRASE_WORDS); j > i + 1; j -= 1) {
        const phrase = words.slice(i + 1, j).join(' ');
        const list = byName.get(phrase);
        if (!list) continue;
        for (const target of list) {
          if (target === p || seen.has(target)) continue;
          seen.add(target);
          counts.set(target, (counts.get(target) ?? 0) + 1);
        }
        i = j - 1;
        break;
      }
    }
  }
  return counts;
}

/** True when the folded display name carries one of the brands as whole words. */
export function hasBrand(name, brandSet) {
  if (brandSet.size === 0) return false;
  const words = fold(name);
  if (!words) return false;
  const padded = ` ${words} `;
  for (const brand of brandSet) {
    if (padded.includes(` ${brand} `)) return true;
  }
  return false;
}

/**
 * Filter + score one city's places in place. Drops junk, sets `p.s` (0-100),
 * then caps the city at `limits.maxPlacesPerCity` by dropping the lowest `s`.
 *
 * @param {{city:object, pipeline:object, placesConfig:object, brands?:string[], stats?:object}} opts
 */
export function applyPlaceFilter({ city, pipeline, placesConfig, brands = [], stats = {} }) {
  const cfg = pipeline.places;
  const classes = prepareClasses(placesConfig);
  const brandSet = new Set((brands ?? []).map((b) => fold(b)).filter(Boolean));

  const nearCounts = countNearMentions(city.places);
  let maxNear = 0;
  for (const n of nearCounts.values()) if (n > maxNear) maxNear = n;
  const L = (x) => (maxNear > 0 ? Math.log(1 + x) / Math.log(1 + maxNear) : 0);

  const classCounts = {};
  const droppedTypes = new Map();
  const kept = [];
  let dropped = 0;
  for (const p of city.places) {
    const cls = classOf(p, classes);
    const near = nearCounts.get(p) ?? 0;
    const brand = hasBrand(p.n, brandSet);
    const manual = Boolean(p.manual);
    const large =
      (p.areaM2 ?? 0) >= cfg.largePolygonM2 && !/^landuse=farm/.test(String(p.type ?? ''));
    const keep = Boolean(cls) || near >= cfg.nearMentionsKeep || brand || large || manual;
    if (!keep) {
      dropped += 1;
      droppedTypes.set(p.type, (droppedTypes.get(p.type) ?? 0) + 1);
      continue;
    }
    const weight = cls
      ? cls.weight
      : brand
        ? cfg.brandWeight
        : manual
          ? (cfg.manualWeight ?? 1)
          : 0;
    const score =
      cfg.score.class * weight +
      cfg.score.nearMentions * L(near) +
      (large ? cfg.score.largePolygon : 0) +
      (p.wikidata ? cfg.score.wikidata : 0);
    p.s = Math.max(0, Math.min(100, Math.round(score)));
    if (cls) classCounts[cls.name] = (classCounts[cls.name] ?? 0) + 1;
    kept.push(p);
  }
  city.places = kept;

  const maxPlaces = pipeline.limits?.maxPlacesPerCity ?? 30000;
  let capped = 0;
  if (city.places.length > maxPlaces) {
    city.places.sort(
      (a, b) => b.s - a.s || (a.n < b.n ? -1 : a.n > b.n ? 1 : 0) || a.lat - b.lat || a.lon - b.lon,
    );
    capped = city.places.length - maxPlaces;
    city.places = city.places.slice(0, maxPlaces);
  }

  stats.droppedPlaces = (stats.droppedPlaces ?? 0) + dropped;
  stats.cappedPlaces = (stats.cappedPlaces ?? 0) + capped;
  stats.keptPlaces = (stats.keptPlaces ?? 0) + city.places.length;
  stats.keptPlacesByCity ??= {};
  stats.keptPlacesByCity[city.bucket.id] = city.places.length;
  if (capped > 0) {
    stats.cappedByCity ??= {};
    stats.cappedByCity[city.bucket.id] = capped;
  }
  stats.placeClasses ??= {};
  for (const [name, count] of Object.entries(classCounts)) {
    stats.placeClasses[name] = (stats.placeClasses[name] ?? 0) + count;
  }
  stats.droppedTypes ??= {};
  for (const [type, count] of droppedTypes) {
    stats.droppedTypes[type] = (stats.droppedTypes[type] ?? 0) + count;
  }
  stats.droppedTypes = Object.fromEntries(
    Object.entries(stats.droppedTypes)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 40),
  );
}
