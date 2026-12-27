/**
 * Turns raw extracted features into publishable records (v2 direction):
 *   assign city -> clean name -> merge duplicates -> major localities ->
 *   parents -> record
 *
 * Record shape (compact on purpose, it ships to mobile clients):
 *   area  { "k":"a", "n":"Pashan", "c":"pune", "g":[18.53,73.79], "s":80 }
 *   place { "k":"p", "n":"Wakad Chowk", "c":"pune", "a":"Wakad", "g":[...], "s":50 }
 */

import { GridIndex, round5 } from './geo.js';
import {
  canonicalName,
  dedupeKey,
  fold,
  makeAliasContext,
  nameSimilarity,
  normalizeName,
  numbersOf,
} from './normalize.js';
import { applyNameRule, selectMajorLocalities } from './localities.js';
import { assignParents, parseParent } from './parents.js';
import { applyPlaceFilter } from './places.js';

/** §11 invariant: no two records within 500 m share a folded name and `a`. */
export const FINAL_DUPLICATE_RADIUS_M = 500;
const MAX_PHRASE_WORDS = 6;

/** Placeholder score for places until the class-weighted score (section 7). */
function provisionalPlaceScore(rich) {
  return Math.max(0, Math.min(100, Math.round((rich ?? 0) * 8)));
}

const clampScore = (value) => Math.max(0, Math.min(100, Math.round(value)));

/** Area `s` = 100 x the 5.3 score. */
function areaScore(area) {
  return clampScore((area.score ?? 0) * 100);
}

/**
 * Place `s`: the §7 class-weighted score once the filter ran, else the
 * locality score for a demoted junction, else the provisional richness score.
 */
function placeScore(place) {
  if (place.s !== undefined) return place.s;
  if (place.score !== undefined) return clampScore(place.score * 100);
  return provisionalPlaceScore(place.rich);
}

function newStats() {
  return {
    droppedOutsideBucket: 0,
    droppedOtherCity: 0,
    droppedNoName: 0,
    droppedCityNamed: 0,
    nameRulePlaces: 0,
    nameRuleLocalities: 0,
    mergedAreas: 0,
    mergedPlaces: 0,
    finalMerged: 0,
    droppedPlaces: 0,
    cappedPlaces: 0,
    areasKept: 0,
    placesKept: 0,
    manualAreas: 0,
    manualPlaces: 0,
    metroCopies: 0,
  };
}

/**
 * Count how often every word phrase occurs across the city's names + addresses
 * (up to MAX_PHRASE_WORDS words). Used to decide which duplicate spelling the
 * city actually uses (section 4: "keep the one that addresses and names use
 * most").
 */
function buildPhraseCounts(texts) {
  const counts = new Map();
  for (const text of texts) {
    if (!text) continue;
    const words = text.split(' ').filter(Boolean);
    for (let i = 0; i < words.length; i += 1) {
      let phrase = '';
      const last = Math.min(words.length, i + MAX_PHRASE_WORDS);
      for (let j = i; j < last; j += 1) {
        phrase = j === i ? words[j] : `${phrase} ${words[j]}`;
        counts.set(phrase, (counts.get(phrase) ?? 0) + 1);
      }
    }
  }
  return counts;
}

/** Add the loser's name and alternates to the survivor's `x` (search only). */
function mergeAlternates(target, other) {
  const seen = new Set([fold(target.n)]);
  for (const alt of target.x ?? []) seen.add(fold(alt));
  const add = (name) => {
    if (!name) return;
    const key = fold(name);
    if (!key || seen.has(key)) return;
    seen.add(key);
    if (!target.x) target.x = [];
    target.x.push(name);
  };
  add(other.n);
  for (const alt of other.x ?? []) add(alt);
}

/** Canonicalise the alternates of a record and drop any that repeat its name. */
function normalizeAlternates(alts, displayName, ctx) {
  const seen = new Set([fold(displayName)]);
  const out = [];
  for (const raw of alts ?? []) {
    const name = canonicalName(raw, ctx);
    if (!name) continue;
    const key = fold(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/**
 * Merge duplicates of one kind (section 4): at least `threshold` similar after
 * alias / drop-token normalisation and within `radiusM`, never when the
 * numbers differ. Survivor order: manual records first, then the spelling the
 * city's addresses and names use most, then the richer / polygon feature.
 */
function mergeDuplicates(records, { radiusM, threshold, counts }) {
  const mentionOf = (r) => counts.get(fold(r.n)) ?? 0;
  records.sort((a, b) => {
    if (Boolean(a.manual) !== Boolean(b.manual)) return a.manual ? -1 : 1;
    const ma = mentionOf(a);
    const mb = mentionOf(b);
    if (ma !== mb) return mb - ma;
    if (a.rich !== b.rich) return b.rich - a.rich;
    if (a.polygon !== b.polygon) return b.polygon - a.polygon;
    const fa = fold(a.n);
    const fb = fold(b.n);
    if (fa !== fb) return fa < fb ? -1 : 1;
    if (a.n !== b.n) return a.n < b.n ? -1 : 1;
    if (a.lat !== b.lat) return a.lat - b.lat;
    return a.lon - b.lon;
  });

  const grid = new GridIndex(Math.max(0.002, radiusM / 111320));
  const numbers = new Map(records.map((r) => [r, numbersOf(r.key)]));
  const minLenFactor = 1 - threshold;
  const kept = [];
  let dropped = 0;
  for (const rec of records) {
    const recNumbers = numbers.get(rec);
    let dup = null;
    for (const cand of grid.near(rec.lat, rec.lon, radiusM)) {
      const other = cand.item;
      if (numbers.get(other) !== recNumbers) continue;
      // cheap length prefilter before the edit distance
      const maxLen = Math.max(rec.key.length, other.key.length);
      if (Math.abs(rec.key.length - other.key.length) > minLenFactor * maxLen) continue;
      if (nameSimilarity(rec.key, other.key) < threshold) continue;
      dup = other;
      break;
    }
    if (dup) {
      mergeAlternates(dup, rec);
      dropped += 1;
      continue;
    }
    grid.insert(rec, rec.lat, rec.lon);
    kept.push(rec);
  }
  return { kept, dropped };
}

/**
 * Final pass after parents are assigned: §11 says no two records within 500 m
 * may share a folded name and `a`. Areas and places are merged together (an
 * area wins over a place of the same name), highest `s` first. Returns the
 * dropped → kept pairs so parent references can be renamed.
 */
function mergeSameNameSameParent(records, radiusM, tokens = null) {
  records.sort(
    (a, b) =>
      (a.k === b.k ? 0 : a.k === 'a' ? -1 : 1) ||
      b.s - a.s ||
      (a.n < b.n ? -1 : a.n > b.n ? 1 : 0) ||
      a.g[0] - b.g[0] ||
      a.g[1] - b.g[1],
  );
  const grid = new GridIndex(Math.max(0.002, radiusM / 111320));
  const keys = new Map(records.map((r) => [r, `${fold(r.n, tokens)}|${r.a ?? ''}`]));
  const kept = [];
  const renames = [];
  let dropped = 0;
  for (const rec of records) {
    const key = keys.get(rec);
    let dup = null;
    for (const cand of grid.near(rec.g[0], rec.g[1], radiusM)) {
      if (keys.get(cand.item) !== key) continue;
      dup = cand.item;
      break;
    }
    if (dup) {
      mergeAlternates(dup, rec);
      // Only an area can be a parent, so only area renames rewrite `a`.
      if (rec.k === 'a' && rec.n !== dup.n) renames.push([rec, dup]);
      dropped += 1;
      continue;
    }
    grid.insert(rec, rec.g[0], rec.g[1]);
    kept.push(rec);
  }
  return { kept, dropped, renames };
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
        postOffices: [],
      };
      cities.set(bucket.id, city);
    }
    return city;
  };

  // ---- Phase 1: city assignment + cleaned, canonical naming ----------------
  for (const f of features) {
    const buckets = config.findBuckets
      ? config.findBuckets(f.lat, f.lon)
      : [config.findBucket(f.lat, f.lon)].filter(Boolean);
    if (buckets.length === 0) {
      stats.droppedOutsideBucket += 1;
      continue;
    }
    if (buckets.length > 1) stats.metroCopies += buckets.length - 1;
    for (const bucket of buckets) {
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
      if (f.type === 'amenity=post_office') {
        city.postOffices.push({ n: name, lat: round5(f.lat), lon: round5(f.lon) });
      }
      const rec = {
        k: f.k,
        n: name,
        key: dedupeKey(name, city.ctx),
        type: f.type,
        rich: f.rich ?? 0,
        polygon: f.polygon ? 1 : 0,
        areaM2: f.areaM2 ?? 0,
        wikidata: Boolean(f.wikidata),
        lat: round5(f.lat),
        lon: round5(f.lon),
        x: normalizeAlternates(f.alt, name, city.ctx),
        addr: f.addr ?? null,
      };
      if (f.k === 'a') city.areas.push(rec);
      else city.places.push(rec);
    }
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
        areaM2: 0,
        wikidata: false,
        lat: round5(a.lat),
        lon: round5(a.lon),
        x: [],
        addr: null,
        manual: true,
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
        areaM2: 0,
        wikidata: false,
        lat: round5(p.lat),
        lon: round5(p.lon),
        x: [],
        addr: null,
        manual: true,
        configParent: p.a ? canonicalName(p.a, city.ctx) : null,
        manualParent: p.a ? canonicalName(p.a, city.ctx) : null,
      });
      stats.manualPlaces += 1;
    }
  }

  // ---- Phase 1c: name rule (chowk/phata -> place under its base) -----------
  for (const city of cities.values()) {
    applyNameRule({ city, pipeline: config.pipeline, stats });
  }

  // ---- Phase 2: merge duplicates inside every bucket (§4) -------------------
  const dedupeCfg = config.pipeline?.dedupe ?? {};
  const similarityThreshold = dedupeCfg.similarity ?? 0.85;
  const placeRadiusM = dedupeCfg.placeRadiusM ?? 200;
  const areaRadiusM = dedupeCfg.areaRadiusM ?? 1500;
  for (const city of cities.values()) {
    const texts = [];
    for (const r of [...city.areas, ...city.places]) {
      texts.push(fold(r.n));
      if (r.addr) texts.push(fold(r.addr));
    }
    const counts = buildPhraseCounts(texts);
    const areas = mergeDuplicates(city.areas, {
      radiusM: areaRadiusM,
      threshold: similarityThreshold,
      counts,
    });
    const places = mergeDuplicates(city.places, {
      radiusM: placeRadiusM,
      threshold: similarityThreshold,
      counts,
    });
    city.areas = areas.kept;
    city.places = places.kept;
    stats.mergedAreas += areas.dropped;
    stats.mergedPlaces += places.dropped;
  }

  // ---- Phase 3: major localities (§5), parents (§6), record emission -------
  const out = [];
  const placeTypes = new Map();
  for (const city of cities.values()) {
    const cityId = city.bucket.id;

    // The city itself is never a record: drop anything named the same as the
    // city (display name, default name or slug) before parents are assigned,
    // so no parent ever points at it.
    const bucketNames = new Set(
      [city.bucket.displayName, city.bucket.n, city.bucket.id]
        .filter(Boolean)
        .map((s) => normalizeName(s)),
    );
    const keepRecord = (r) => !bucketNames.has(normalizeName(r.n));
    const before = city.areas.length + city.places.length;
    city.areas = city.areas.filter(keepRecord);
    city.places = city.places.filter(keepRecord);
    stats.droppedCityNamed += before - (city.areas.length + city.places.length);

    // A manual parent from config/cities/<id>.json must name an area (or the
    // bucket display name) so a typo fails the build instead of shipping.
    for (const p of city.places) {
      if (!p.configParent) continue;
      const key = dedupeKey(p.configParent, city.ctx);
      if (!city.areas.some((a) => a.key === key) && p.configParent !== city.bucket.displayName) {
        throw new Error(
          `config/cities/${cityId}.json: place "${p.n}" names parent area "${p.configParent}", ` +
            `which is not an area in bucket "${cityId}" ` +
            `(add it under addAreas, or use the bucket display name "${city.bucket.displayName}")`,
        );
      }
    }

    // §5 major localities, then §6 parents for every other record.
    const { majors } = selectMajorLocalities({ city, pipeline: config.pipeline, stats });
    assignParents({ city, pipeline: config.pipeline, majors, stats });

    // §7 filter + score the places (areas always stay).
    applyPlaceFilter({
      city,
      pipeline: config.pipeline,
      placesConfig: config.places,
      brands: config.brands,
      stats,
    });

    // Emit this city's records, then the §11 final pass: no two records within
    // 500 m may share a folded name and `a`.
    const finalRadius = config.pipeline?.dedupe?.finalRadiusM ?? FINAL_DUPLICATE_RADIUS_M;
    const areaRecs = [];
    for (const a of city.areas) {
      const rec = { k: 'a', n: a.n, c: cityId, g: [a.lat, a.lon], s: areaScore(a) };
      if (a.a) rec.a = a.a;
      if (a.x && a.x.length > 0) rec.x = a.x;
      areaRecs.push(rec);
    }
    const placeRecs = [];
    for (const p of city.places) {
      placeTypes.set(p.type, (placeTypes.get(p.type) ?? 0) + 1);
      const rec = { k: 'p', n: p.n, c: cityId, a: p.a, g: [p.lat, p.lon], s: placeScore(p) };
      if (p.x && p.x.length > 0) rec.x = p.x;
      placeRecs.push(rec);
    }
    const merged = mergeSameNameSameParent([...areaRecs, ...placeRecs], finalRadius, city.ctx.tokens);
    stats.finalMerged += merged.dropped;
    if (merged.renames.length > 0) {
      // A dropped area keeps its places' `a` pointing at it: rewrite those to
      // the surviving record's name (same folded name, different spelling).
      const rename = new Map(merged.renames.map(([dropped, kept]) => [dropped.n, kept.n]));
      const areaNames = new Set(areaRecs.map((r) => r.n));
      for (const [dropped] of merged.renames) areaNames.add(dropped.n);
      for (const rec of merged.kept) {
        if (!rec.a) continue;
        const parts = parseParent(rec.a, areaNames);
        if (!parts) continue;
        rec.a = parts.map((part) => rename.get(part) ?? part).join(', ');
      }
    }
    for (const rec of merged.kept) out.push(rec);
    stats.areasKept += merged.kept.filter((r) => r.k === 'a').length;
    stats.placesKept += merged.kept.filter((r) => r.k === 'p').length;
  }


  log?.info(
    `assembled ${stats.areasKept} areas + ${stats.placesKept} places in ${cities.size} buckets ` +
      `(merged ${stats.mergedAreas} areas, ${stats.mergedPlaces} places; ` +
      `manual ${stats.manualAreas} areas + ${stats.manualPlaces} places)`,
  );
  stats.placeTypes = Object.fromEntries(
    [...placeTypes.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 80),
  );

  return { records: out, stats, cityIds: [...cities.keys()].sort() };
}
