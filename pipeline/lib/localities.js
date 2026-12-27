/**
 * Locality hierarchy rules (v2 direction, section 5).
 *
 *   5.1 name rule   applyNameRule(): "X Chowk|Phata|..." is a place under X,
 *                   "X Phase N|Stage N|Extension" is a locality under X.
 *   5.2 mining      mineLocalities(): locality names from address segments.
 *   5.3 scoring     scoreLocalities(): L(mentions), density, tag, post office,
 *                   wikidata -> score 0..1.
 *   5.4 selection   selectMajorLocalities(): eligible + gap rule + cell coverage
 *                   + the 90% coverage loop -> the major localities.
 *
 * All numbers come from config/pipeline.json (`nameRule`, `mining`,
 * `localities`).
 */

import { GridIndex, haversineM, round5 } from './geo.js';
import { canonicalName, cleanName, collapseSpace, dedupeKey, fold, normalizeName } from './normalize.js';

const MAX_PHRASE_WORDS = 6;

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
}

function suffixRegex(suffixes) {
  const parts = (suffixes ?? []).filter(Boolean).map(escapeRegex);
  if (parts.length === 0) return null;
  return new RegExp(`^(.+?)\\s+(?:${parts.join('|')})$`, 'i');
}

/** "X Phase 2", "X Stage 2", "X Extension" (the suffix may carry a number). */
function localitySuffixRegex(suffixes) {
  const parts = (suffixes ?? []).filter(Boolean).map(escapeRegex);
  if (parts.length === 0) return null;
  return new RegExp(`^(.+?)\\s+(?:${parts.join('|')})(?:\\s+\\S.*)?$`, 'i');
}

function pushMap(map, key, value) {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}

/**
 * Apply the name rule (5.1) to one city's candidate arrays in place.
 *
 * - an area named "<base> <place suffix>" becomes a PLACE under <base>
 * - an area named "<base> Phase|Stage N|Extension" stays an area under <base>
 * - a place with either form gets <base> as its parent
 *
 * <base> must be an existing area within `baseRadiusM` (a place is never a
 * parent). With no such base the record is left untouched and competes like
 * any other name (a junction name that loses becomes a place in 5.4).
 *
 * @param {{city:object, pipeline:object, stats:object}} opts
 */
export function applyNameRule({ city, pipeline, stats }) {
  const cfg = pipeline?.nameRule;
  if (!cfg) return;
  const placeRe = suffixRegex(cfg.placeSuffixes);
  const localityRe = localitySuffixRegex(cfg.localitySuffixes);
  if (!placeRe && !localityRe) return;
  const radius = cfg.baseRadiusM ?? 3000;
  const localityRadius = cfg.localityBaseRadiusM ?? radius;

  // Base lookup: area candidates by normalised name.
  const areaByName = new Map();
  for (const a of city.areas) pushMap(areaByName, normalizeName(a.n), a);

  const findBase = (rec, baseName, maxDistM) => {
    const list = areaByName.get(normalizeName(baseName));
    if (!list) return null;
    let best = null;
    let bestD = maxDistM;
    for (const a of list) {
      if (a === rec) continue;
      const d = haversineM(rec.lat, rec.lon, a.lat, a.lon);
      if (d <= bestD) {
        bestD = d;
        best = a;
      }
    }
    return best;
  };

  const remainingAreas = [];
  const movedToPlaces = [];
  for (const a of city.areas) {
    const m = placeRe ? placeRe.exec(a.n) : null;
    const base = m ? findBase(a, m[1], radius) : null;
    if (base) {
      a.k = 'p';
      a.manualParent = base.n;
      a.nameRule = true;
      movedToPlaces.push(a);
      stats.nameRulePlaces = (stats.nameRulePlaces ?? 0) + 1;
      continue;
    }
    const lm = localityRe ? localityRe.exec(a.n) : null;
    const localityBase = lm ? findBase(a, lm[1], localityRadius) : null;
    if (localityBase) {
      a.manualParent = localityBase.n;
      a.nameRule = true;
      stats.nameRuleLocalities = (stats.nameRuleLocalities ?? 0) + 1;
    }
    remainingAreas.push(a);
  }
  city.areas = remainingAreas;

  for (const p of city.places) {
    const m = placeRe ? placeRe.exec(p.n) : null;
    const base = m ? findBase(p, m[1], radius) : null;
    if (base) {
      p.manualParent = base.n;
      p.nameRule = true;
      stats.nameRulePlaces = (stats.nameRulePlaces ?? 0) + 1;
      continue;
    }
    const lm = localityRe ? localityRe.exec(p.n) : null;
    const localityBase = lm ? findBase(p, lm[1], localityRadius) : null;
    if (localityBase) {
      p.manualParent = localityBase.n;
      p.nameRule = true;
      stats.nameRuleLocalities = (stats.nameRuleLocalities ?? 0) + 1;
    }
  }
  for (const moved of movedToPlaces) city.places.push(moved);
}

// ---- 5.2 mine locality names from addresses --------------------------------

const SEGMENT_SPLIT_RE = /[,;()\[\]\-\u2013\u2014]/;
const NON_RESIDENTIAL_TYPE_RE = /^(amenity|shop|tourism|leisure|office|railway|historic)=/;

function stripLeadingPrefixes(segment, prefixes) {
  let s = segment;
  const sorted = [...(prefixes ?? [])].sort((a, b) => b.length - a.length);
  let changed = true;
  while (changed) {
    changed = false;
    const lower = s.toLowerCase();
    for (const p of sorted) {
      if (lower === p) return '';
      if (lower.startsWith(`${p} `)) {
        s = s.slice(p.length).trim();
        changed = true;
        break;
      }
    }
  }
  return s;
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function medianPoint(points) {
  return {
    lat: median(points.map((p) => p.lat)),
    lon: median(points.map((p) => p.lon)),
  };
}

/** Middle of the densest `cellM` cell of the given points. */
function densestCellCenter(points, cellM = 1000) {
  const cellDeg = cellM / 111320;
  const counts = new Map();
  let best = null;
  for (const p of points) {
    const cy = Math.floor(p.lat / cellDeg);
    const cosLat = Math.max(0.01, Math.cos((p.lat * Math.PI) / 180));
    const cx = Math.floor((p.lon * cosLat) / cellDeg);
    const key = `${cy}:${cx}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (!best || n > best.n) best = { n, cy, cx };
  }
  if (!best) return { lat: points[0].lat, lon: points[0].lon };
  const lat = (best.cy + 0.5) * cellDeg;
  const lon = ((best.cx + 0.5) * cellDeg) / Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  return { lat, lon };
}

function endsWithAny(key, suffixes) {
  const words = key.split(' ');
  return suffixes.includes(words[words.length - 1]);
}

/**
 * Mine locality candidates from the places' address segments (5.2).
 *
 * @returns {Array<{key:string, name:string, lat:number, lon:number, mined:true}>}
 */
export function mineLocalities({ city, pipeline, existingKeys = new Set() }) {
  const cfg = pipeline.mining;
  const ignore = new Set((cfg.ignoreSegments ?? []).map(fold));
  for (const name of [city.bucket.displayName, city.bucket.n, city.bucket.id]) {
    if (name) ignore.add(fold(name));
  }
  const dropPrefixes = new Set((cfg.dropPrefixes ?? []).map(fold));
  const roadSuffixes = (cfg.roadSuffixes ?? []).map(fold);

  // A name that is a mall, college or other non-residential place is never a locality.
  const nonResidential = new Set();
  for (const p of city.places) {
    if (NON_RESIDENTIAL_TYPE_RE.test(String(p.type ?? ''))) nonResidential.add(fold(p.n));
  }

  const segments = new Map();
  for (const p of city.places) {
    if (!p.addr) continue;
    const seen = new Set();
    for (const raw of String(p.addr).split(SEGMENT_SPLIT_RE)) {
      let seg = cleanName(raw);
      if (!seg) continue;
      seg = collapseSpace(stripLeadingPrefixes(seg, cfg.stripPrefixes));
      if (!seg) continue;
      if (seg.length < cfg.minSegmentLen || seg.length > cfg.maxSegmentLen) continue;
      if (!/[A-Za-z]/.test(seg)) continue;
      const key = fold(seg);
      if (!key || seen.has(key)) continue;
      if (ignore.has(key) || nonResidential.has(key) || existingKeys.has(key)) continue;
      if (dropPrefixes.has(key.split(' ')[0])) continue;
      seen.add(key);
      let entry = segments.get(key);
      if (!entry) {
        entry = { key, raw: seg, places: [] };
        segments.set(key, entry);
      }
      entry.places.push(p);
    }
  }

  const out = [];
  for (const entry of segments.values()) {
    const count = entry.places.length;
    if (count < cfg.minPlaces) continue;
    const isRoad = endsWithAny(entry.key, roadSuffixes);
    const roadQualifies = isRoad && count >= cfg.roadMinPlaces;
    if (!roadQualifies) {
      const mid = medianPoint(entry.places);
      let within = 0;
      for (const p of entry.places) {
        if (haversineM(mid.lat, mid.lon, p.lat, p.lon) <= cfg.clusterRadiusM) within += 1;
      }
      if (within / count < cfg.clusterShare) continue;
    }
    const pos = isRoad ? densestCellCenter(entry.places) : medianPoint(entry.places);
    out.push({
      key: entry.key,
      name: canonicalName(entry.raw, city.ctx),
      lat: round5(pos.lat),
      lon: round5(pos.lon),
      mined: true,
    });
  }
  return out;
}

// ---- 5.3 scoring -----------------------------------------------------------

/**
 * Match the longest candidate names found in a folded text, word by word
 * ("Baner Road" is not "Baner"). Returns the matched keys.
 */
export function matchNames(text, nameMap) {
  const words = text.split(' ').filter(Boolean);
  const out = [];
  let i = 0;
  while (i < words.length) {
    let hit = null;
    let len = 0;
    for (let j = Math.min(words.length, i + MAX_PHRASE_WORDS); j > i; j -= 1) {
      const phrase = words.slice(i, j).join(' ');
      if (nameMap.has(phrase)) {
        hit = phrase;
        len = j - i;
        break;
      }
    }
    if (hit) {
      out.push(hit);
      i += len;
    } else {
      i += 1;
    }
  }
  return out;
}

function maxOf(list, pick) {
  let max = 0;
  for (const item of list) {
    const v = pick(item);
    if (v > max) max = v;
  }
  return max;
}

/** Fill `mentions`, `density`, `post`, `wikidata` and `score` on every candidate. */
export function scoreLocalities({ city, pipeline, candidates }) {
  const cfg = pipeline.localities;
  const places = city.places;
  const grid = new GridIndex(0.01);
  for (const p of places) grid.insert(p, p.lat, p.lon);

  const byName = new Map();
  for (const c of candidates) pushMap(byName, c.key, c);
  for (const c of candidates) c.mentionPlaces = [];

  for (const p of places) {
    const text = fold(p.addr ? `${p.n} ${p.addr}` : p.n);
    for (const key of matchNames(text, byName)) {
      for (const c of byName.get(key)) c.mentionPlaces.push(p);
    }
  }

  const postOffices = city.postOffices ?? [];
  const postMatches = (c) => {
    for (const po of postOffices) {
      if (haversineM(c.lat, c.lon, po.lat, po.lon) > cfg.postOfficeRadiusM) continue;
      if (` ${fold(po.n)} `.includes(` ${c.key} `)) return true;
    }
    return false;
  };

  for (const c of candidates) {
    let mentions = 0;
    for (const p of c.mentionPlaces) {
      if (haversineM(c.lat, c.lon, p.lat, p.lon) <= cfg.mentionsRadiusM) mentions += 1;
    }
    c.mentions = mentions;
    c.density = grid.near(c.lat, c.lon, cfg.densityRadiusM).length;
    c.post = postMatches(c) ? 1 : 0;
    c.wikidata = c.wikidata ? 1 : 0;
  }

  const maxMentions = Math.max(1, maxOf(candidates, (c) => c.mentions));
  const maxDensity = Math.max(1, maxOf(candidates, (c) => c.density));
  const L = (x, max) => Math.log(1 + x) / Math.log(1 + max);
  const medianMentions = median(candidates.map((c) => c.mentions));
  const useFallback = medianMentions < (cfg.fallbackMedianMentions ?? 3);
  const weights = useFallback ? cfg.fallbackWeights : cfg.weights;
  for (const c of candidates) {
    let score =
      weights.density * L(c.density, maxDensity) +
      weights.tag * c.tag +
      weights.post * c.post +
      weights.wikidata * c.wikidata;
    if (!useFallback) score += weights.mentions * L(c.mentions, maxMentions);
    c.score = score;
  }
  return { useFallback, medianMentions, maxMentions, maxDensity };
}



// ---- 5.4 selection ---------------------------------------------------------

function tagValueOf(area) {
  const type = String(area.type ?? '');
  if (type.startsWith('place=')) return type.slice(6);
  if (type === 'manual') return 'manual';
  return null;
}

function compareCandidates(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  if (b.mentions !== a.mentions) return b.mentions - a.mentions;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.lat !== b.lat) return a.lat - b.lat;
  return a.lon - b.lon;
}

/** Every 1 km cell that holds places, densest first. */
function placeCells(places, cellM) {
  const cellDeg = cellM / 111320;
  const cells = new Map();
  for (const p of places) {
    const cy = Math.floor(p.lat / cellDeg);
    const cosLat = Math.max(0.01, Math.cos((p.lat * Math.PI) / 180));
    const cx = Math.floor((p.lon * cosLat) / cellDeg);
    const key = `${cy}:${cx}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = { cy, cx, count: 0 };
      cells.set(key, cell);
    }
    cell.count += 1;
  }
  const out = [];
  for (const cell of cells.values()) {
    const lat = (cell.cy + 0.5) * cellDeg;
    const lon = ((cell.cx + 0.5) * cellDeg) / Math.max(0.01, Math.cos((lat * Math.PI) / 180));
    out.push({ lat, lon, count: cell.count });
  }
  out.sort((a, b) => b.count - a.count || a.lat - b.lat || a.lon - b.lon);
  return out;
}

/**
 * The 5.4 selection loop: eligible candidates by score with the gap rule, then
 * a pass over dense cells with no hub nearby, then lower the score threshold
 * while under `coverageTarget` of places are within the coverage radius.
 */
function selectHubs({ candidates, places, cfg, isState, mentionsReliable }) {
  const placesInCity = places.length;
  const minMentions = Math.max(cfg.minMentionsFloor, cfg.minMentionsPerPlace * placesInCity);
  // 5.1 name-rule localities ("X Phase 2", "X Extension") are under X by definition.
  const eligible = candidates.filter((c) => !c.locked && (c.tag >= 0.8 || c.mentions >= minMentions));
  eligible.sort(compareCandidates);
  const medianEligible = median(eligible.map((c) => c.mentions));
  const gapSmall = isState ? cfg.stateGapM : cfg.gapSmallM;
  const gapLarge = isState ? cfg.stateGapM : cfg.gapLargeM;
  const coverRadius = isState ? cfg.stateCoverageRadiusM : cfg.cellCoverRadiusM;
  const cells = placeCells(places, cfg.cellSizeM);
  const gapCell = Math.max(0.005, gapLarge / 111320);
  const coverCell = Math.max(0.005, coverRadius / 111320);

  let threshold = cfg.baseScoreThreshold;
  for (;;) {
    const hubs = [];
    const chosen = new Set();
    const gapGrid = new GridIndex(gapCell);
    for (const c of eligible) {
      if (c.score < threshold) continue;
      // With too few mentions to trust (5.3 fallback), the mentions branch
      // below would be trivially true, so use the wide gap for every candidate.
      const gap =
        mentionsReliable && c.mentions >= (cfg.gapMentionFactor ?? 3) * medianEligible
          ? gapSmall
          : gapLarge;
      if (gapGrid.near(c.lat, c.lon, gap).length > 0) continue;
      hubs.push(c);
      chosen.add(c);
      gapGrid.insert(c, c.lat, c.lon);
    }
    const coverGrid = new GridIndex(coverCell);
    for (const h of hubs) coverGrid.insert(h, h.lat, h.lon);
    for (const cell of cells) {
      if (cell.count < cfg.cellMinPlaces) continue;
      if (coverGrid.near(cell.lat, cell.lon, coverRadius).length > 0) continue;
      let best = null;
      for (const c of candidates) {
        if (chosen.has(c) || c.locked) continue;
        if (haversineM(cell.lat, cell.lon, c.lat, c.lon) > coverRadius) continue;
        if (!best || compareCandidates(c, best) < 0) best = c;
      }
      if (best) {
        hubs.push(best);
        chosen.add(best);
        coverGrid.insert(best, best.lat, best.lon);
      }
    }
    let covered = 0;
    for (const p of places) {
      if (coverGrid.near(p.lat, p.lon, coverRadius).length > 0) covered += 1;
    }
    const coverage = placesInCity > 0 ? covered / placesInCity : 1;
    if (coverage >= cfg.coverageTarget || threshold - cfg.coverageStep < cfg.baseScoreFloor) {
      return { hubs, threshold, coverage };
    }
    threshold -= cfg.coverageStep;
  }
}


/**
 * 5.2 + 5.3 + 5.4 for one city. Adds the mined locality records to
 * `city.areas`, marks the chosen hubs `major`, stores each area's score and
 * demotes junction-named losers to places.
 *
 * @returns {{majors:Array<object>, candidates:Array<object>, threshold:number, coverage:number}}
 */
export function selectMajorLocalities({ city, pipeline, stats = {} }) {
  const cfg = pipeline.localities;
  const isState = city.bucket.kind === 'state';
  const candidates = [];
  const byKey = new Map();
  for (const a of city.areas) {
    const tagValue = tagValueOf(a);
    const c = {
      area: a,
      key: fold(a.n),
      name: a.n,
      lat: a.lat,
      lon: a.lon,
      tagValue,
      tag: cfg.tagWeights[tagValue] ?? 0,
      wikidata: a.wikidata ? 1 : 0,
      mined: false,
      locked: Boolean(a.nameRule),
    };
    candidates.push(c);
    if (!byKey.has(c.key)) byKey.set(c.key, c);
  }

  // 5.2: a mined candidacy stays as an area record (section 7).
  const mined = mineLocalities({ city, pipeline, existingKeys: new Set(byKey.keys()) });
  for (const m of mined) {
    const area = {
      k: 'a',
      n: m.name,
      key: dedupeKey(m.name, city.ctx),
      type: 'mined',
      rich: 0,
      polygon: 0,
      areaM2: 0,
      wikidata: false,
      lat: m.lat,
      lon: m.lon,
      x: [],
      addr: null,
      mined: true,
    };
    city.areas.push(area);
    candidates.push({
      area,
      key: m.key,
      name: m.name,
      lat: m.lat,
      lon: m.lon,
      tagValue: 'mined',
      tag: cfg.tagWeights.mined ?? 0.5,
      wikidata: 0,
      mined: true,
    });
  }

  const scoreInfo = scoreLocalities({ city, pipeline, candidates });
  const { hubs, threshold, coverage } = selectHubs({
    candidates,
    places: city.places,
    cfg,
    isState,
    mentionsReliable: !scoreInfo.useFallback,
  });

  for (const c of candidates) if (c.area) c.area.score = c.score;
  for (const h of hubs) h.area.major = true;

  // 5.1: a junction-named candidate that loses competes no more — it is a place.
  const placeRe = suffixRegex(pipeline.nameRule?.placeSuffixes);
  const remaining = [];
  let demoted = 0;
  for (const a of city.areas) {
    if (!a.major && placeRe && placeRe.test(a.n)) {
      a.k = 'p';
      a.demoted = true;
      city.places.push(a);
      demoted += 1;
      continue;
    }
    remaining.push(a);
  }
  city.areas = remaining;

  stats.majorLocalities = (stats.majorLocalities ?? 0) + hubs.length;
  stats.minedLocalities = (stats.minedLocalities ?? 0) + mined.length;
  stats.demotedJunctions = (stats.demotedJunctions ?? 0) + demoted;
  stats.majorThresholdMin = Math.min(stats.majorThresholdMin ?? 1, threshold);
  stats.majorCoverageMin = Math.min(stats.majorCoverageMin ?? 1, coverage);
  stats.scoreFallbackCities = (stats.scoreFallbackCities ?? 0) + (scoreInfo.useFallback ? 1 : 0);
  return { majors: hubs.map((h) => h.area), candidates, threshold, coverage };
}

