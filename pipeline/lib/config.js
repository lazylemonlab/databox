/**
 * Loads + validates the whole config tree:
 *   config/cities.json            buckets (id, default display name, kind, bbox)
 *   config/extract.json           which OSM tags become records ("type" control)
 *   config/overrides.json         common (all-India) name overrides
 *   config/cities/<id>.json       per-city overrides (display name, aliases, extra records)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { insideBbox } from './geo.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_CITIES_PATH = path.join(REPO_ROOT, 'config', 'cities.json');
export const DEFAULT_OVERRIDES_PATH = path.join(REPO_ROOT, 'config', 'overrides.json');
export const DEFAULT_EXTRACT_PATH = path.join(REPO_ROOT, 'config', 'extract.json');
export const DEFAULT_PIPELINE_PATH = path.join(REPO_ROOT, 'config', 'pipeline.json');
export const DEFAULT_PLACES_PATH = path.join(REPO_ROOT, 'config', 'places.json');
export const DEFAULT_BRANDS_PATH = path.join(REPO_ROOT, 'config', 'brands.json');
export const DEFAULT_CITY_OVERRIDES_DIR = path.join(REPO_ROOT, 'config', 'cities');

function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read ${file}: ${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON in ${file}: ${err.message}`);
  }
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function checkNotes(raw, where) {
  if (raw.notes === undefined) return;
  if (!Array.isArray(raw.notes) || raw.notes.some((n) => typeof n !== 'string')) {
    throw new Error(`${where}: notes must be an array of strings`);
  }
}

function checkStringMap(value, where, { singleWordKeys = false } = {}) {
  if (value === undefined) return;
  if (!isObject(value)) throw new Error(`${where}: must be an object of strings`);
  for (const [key, val] of Object.entries(value)) {
    if (!key.trim()) throw new Error(`${where}: empty key`);
    if (singleWordKeys && /\s/.test(key)) {
      throw new Error(`${where}: key "${key}" must be a single word (use "names" for multi-word overrides)`);
    }
    if (typeof val !== 'string' || !val.trim()) {
      throw new Error(`${where}: value for "${key}" must be a non-empty string`);
    }
  }
}

function checkStringList(value, where) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
    throw new Error(`${where}: must be an array of non-empty strings`);
  }
}

function validateBucket(b, seen) {
  const where = `cities.json bucket ${JSON.stringify(b?.id ?? '(missing id)')}`;
  if (!b || typeof b !== 'object') throw new Error('cities.json: bucket must be an object');
  if (typeof b.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(b.id)) {
    throw new Error(`${where}: id must match /^[a-z0-9][a-z0-9-]*$/`);
  }
  if (seen.has(b.id)) throw new Error(`${where}: duplicate id`);
  seen.add(b.id);
  if (typeof b.n !== 'string' || b.n.trim() === '') throw new Error(`${where}: missing display name "n"`);
  if (b.kind !== 'metro' && b.kind !== 'state') throw new Error(`${where}: kind must be "metro" or "state"`);
  if (!Array.isArray(b.bbox) || b.bbox.length !== 4 || b.bbox.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
    throw new Error(`${where}: bbox must be [minLat, minLng, maxLat, maxLng]`);
  }
  const [minLat, minLng, maxLat, maxLng] = b.bbox;
  if (minLat >= maxLat || minLng >= maxLng) throw new Error(`${where}: bbox min must be < max`);
  if (minLat < -90 || maxLat > 90 || minLng < -180 || maxLng > 180) throw new Error(`${where}: bbox out of range`);
  return b;
}

function validateOverrides(raw) {
  const where = 'config/overrides.json';
  if (!isObject(raw)) throw new Error(`${where}: must be a JSON object`);
  if ('cities' in raw) {
    throw new Error(`${where}: per-city blocks moved to config/cities/<bucket id>.json`);
  }
  const allowed = new Set(['schema', 'notes', 'names', 'displayTokens', 'tokenAliases', 'dropTokens']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`${where}: unknown key "${key}"`);
  }
  checkNotes(raw, where);
  checkStringMap(raw.names, `${where} names`);
  checkStringMap(raw.displayTokens, `${where} displayTokens`, { singleWordKeys: true });
  checkStringMap(raw.tokenAliases, `${where} tokenAliases`);
  checkStringList(raw.dropTokens, `${where} dropTokens`);
}

function validateExtract(raw) {
  const where = 'config/extract.json';
  if (!isObject(raw)) throw new Error(`${where}: must be a JSON object`);
  const allowed = new Set(['schema', 'notes', 'rules', 'exclude']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`${where}: unknown key "${key}"`);
  }
  checkNotes(raw, where);
  if (!Array.isArray(raw.rules) || raw.rules.length === 0) {
    throw new Error(`${where}: "rules" must be a non-empty array`);
  }
  if (raw.exclude !== undefined) {
    if (!Array.isArray(raw.exclude)) throw new Error(`${where}: exclude must be an array`);
    raw.exclude.forEach((entry, i) => {
      const w = `${where} exclude[${i}]`;
      if (!isObject(entry) || Object.keys(entry).length === 0) {
        throw new Error(`${w}: must be a non-empty object of { tag: [values] }`);
      }
      for (const [key, values] of Object.entries(entry)) {
        if (!key.trim()) throw new Error(`${w}: empty tag key`);
        if (!Array.isArray(values) || values.length === 0 || values.some((v) => typeof v !== 'string' || !v)) {
          throw new Error(`${w}.${key} must be a non-empty array of strings`);
        }
      }
    });
  }
  const seen = new Set();
  raw.rules.forEach((rule, i) => {
    const w = `${where} rules[${i}]${typeof rule?.id === 'string' && rule.id ? ` (${rule.id})` : ''}`;
    if (!isObject(rule)) throw new Error(`${w}: must be an object`);
    const allowedRule = new Set(['id', 'k', 'when', 'require', 'nameMatches', 't', 'enabled']);
    for (const key of Object.keys(rule)) {
      if (!allowedRule.has(key)) throw new Error(`${w}: unknown key "${key}"`);
    }
    if (typeof rule.id !== 'string' || !rule.id.trim()) throw new Error(`${w}: id must be a non-empty string`);
    if (seen.has(rule.id)) throw new Error(`${w}: duplicate id "${rule.id}"`);
    seen.add(rule.id);
    if (rule.k !== 'a' && rule.k !== 'p') throw new Error(`${w}: k must be "a" or "p"`);
    if (!isObject(rule.when) || Object.keys(rule.when).length === 0) {
      throw new Error(`${w}: when must be a non-empty object of { tag: [values] }`);
    }
    for (const [key, values] of Object.entries(rule.when)) {
      if (!key.trim()) throw new Error(`${w}: empty tag key in when`);
      if (!Array.isArray(values) || values.length === 0 || values.some((v) => typeof v !== 'string' || !v)) {
        throw new Error(`${w}: when.${key} must be a non-empty array of strings`);
      }
    }
    if (rule.require !== undefined) {
      if (!Array.isArray(rule.require) || rule.require.some((k) => typeof k !== 'string' || !k.trim())) {
        throw new Error(`${w}: require must be an array of tag keys`);
      }
    }
    if (rule.nameMatches !== undefined) {
      if (typeof rule.nameMatches !== 'string' || !rule.nameMatches) {
        throw new Error(`${w}: nameMatches must be a non-empty regex string`);
      }
      try {
        new RegExp(rule.nameMatches, 'i');
      } catch (err) {
        throw new Error(`${w}: nameMatches is not a valid regex: ${err.message}`);
      }
    }
    if (rule.t !== undefined && (typeof rule.t !== 'string' || !rule.t.trim())) {
      throw new Error(`${w}: t must be a non-empty string`);
    }
    if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') {
      throw new Error(`${w}: enabled must be true or false`);
    }
  });
}

function validatePipeline(raw) {
  const where = 'config/pipeline.json';
  if (!isObject(raw)) throw new Error(`${where}: must be a JSON object`);
  checkNotes(raw, where);
  const nr = raw.nameRule;
  if (!isObject(nr)) throw new Error(`${where}: nameRule must be an object`);
  if (!Array.isArray(nr.placeSuffixes) || nr.placeSuffixes.length === 0) {
    throw new Error(`${where}: nameRule.placeSuffixes must be a non-empty array of strings`);
  }
  checkStringList(nr.placeSuffixes, `${where} nameRule.placeSuffixes`);
  checkStringList(nr.localitySuffixes, `${where} nameRule.localitySuffixes`);
  if (typeof nr.baseRadiusM !== 'number' || !(nr.baseRadiusM > 0)) {
    throw new Error(`${where}: nameRule.baseRadiusM must be a positive number`);
  }
  const blocks = ['assignment', 'parents', 'localities', 'mining', 'dedupe', 'places', 'limits'];
  for (const key of blocks) {
    if (raw[key] !== undefined && !isObject(raw[key])) {
      throw new Error(`${where}: ${key} must be an object`);
    }
  }
  for (const key of blocks) {
    const block = raw[key];
    if (!block) throw new Error(`${where}: missing "${key}" block`);
    for (const [name, value] of Object.entries(block)) {
      if (typeof value === 'number' && !(value >= 0)) {
        throw new Error(`${where}: ${key}.${name} must be a non-negative number`);
      }
    }
  }
}

function validatePlaces(raw) {
  const where = 'config/places.json';
  if (!isObject(raw)) throw new Error(`${where}: must be a JSON object`);
  const allowed = new Set(['schema', 'notes', 'classes']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`${where}: unknown key "${key}"`);
  }
  checkNotes(raw, where);
  if (!isObject(raw.classes) || Object.keys(raw.classes).length === 0) {
    throw new Error(`${where}: "classes" must be a non-empty object`);
  }
  for (const [name, cls] of Object.entries(raw.classes)) {
    const w = `${where} classes.${name}`;
    if (!isObject(cls)) throw new Error(`${w}: must be an object`);
    const allowedCls = new Set(['weight', 'types', 'nameMatches']);
    for (const key of Object.keys(cls)) {
      if (!allowedCls.has(key)) throw new Error(`${w}: unknown key "${key}"`);
    }
    if (cls.weight !== undefined && (typeof cls.weight !== 'number' || !(cls.weight >= 0))) {
      throw new Error(`${w}: weight must be a non-negative number`);
    }
    checkStringList(cls.types, `${w} types`);
    if (cls.nameMatches !== undefined) {
      if (typeof cls.nameMatches !== 'string' || !cls.nameMatches) {
        throw new Error(`${w}: nameMatches must be a non-empty regex string`);
      }
      try {
        new RegExp(cls.nameMatches, 'i');
      } catch (err) {
        throw new Error(`${w}: nameMatches is not a valid regex: ${err.message}`);
      }
    }
    if ((cls.types === undefined || cls.types.length === 0) && cls.nameMatches === undefined) {
      throw new Error(`${w}: needs "types" or "nameMatches"`);
    }
  }
}

function validateBrands(raw) {
  const where = 'config/brands.json';
  if (!isObject(raw)) throw new Error(`${where}: must be a JSON object`);
  const allowed = new Set(['schema', 'notes', 'brands']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`${where}: unknown key "${key}"`);
  }
  checkNotes(raw, where);
  if (!Array.isArray(raw.brands)) throw new Error(`${where}: "brands" must be an array`);
  checkStringList(raw.brands, `${where} brands`);
}

function validateCityOverride(raw, file, indiaBbox) {
  const where = `config/cities/${file}`;
  if (!isObject(raw)) throw new Error(`${where}: must be a JSON object`);
  const allowed = new Set([
    'schema', 'notes', 'displayName', 'names', 'displayTokens', 'tokenAliases', 'dropTokens',
    'addAreas', 'addPlaces',
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`${where}: unknown key "${key}"`);
  }
  checkNotes(raw, where);
  if (raw.displayName !== undefined && raw.displayName !== null) {
    if (typeof raw.displayName !== 'string' || !raw.displayName.trim()) {
      throw new Error(`${where}: displayName must be a non-empty string or null`);
    }
  }
  checkStringMap(raw.names, `${where} names`);
  checkStringMap(raw.displayTokens, `${where} displayTokens`, { singleWordKeys: true });
  checkStringMap(raw.tokenAliases, `${where} tokenAliases`);
  checkStringList(raw.dropTokens, `${where} dropTokens`);
  for (const key of ['addAreas', 'addPlaces']) {
    const list = raw[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Error(`${where}: ${key} must be an array`);
    list.forEach((entry, i) => {
      const w = `${where} ${key}[${i}]`;
      if (!isObject(entry)) throw new Error(`${w}: must be an object`);
      const allowedEntry = key === 'addPlaces'
        ? new Set(['n', 'lat', 'lon', 't', 'a'])
        : new Set(['n', 'lat', 'lon', 't']);
      for (const k of Object.keys(entry)) {
        if (!allowedEntry.has(k)) throw new Error(`${w}: unknown key "${k}"`);
      }
      if (typeof entry.n !== 'string' || !entry.n.trim()) throw new Error(`${w}: n must be a non-empty string`);
      if (typeof entry.lat !== 'number' || !Number.isFinite(entry.lat)
        || typeof entry.lon !== 'number' || !Number.isFinite(entry.lon)) {
        throw new Error(`${w}: lat and lon must be numbers`);
      }
      if (!insideBbox(entry.lat, entry.lon, indiaBbox)) {
        throw new Error(`${w}: ${entry.lat},${entry.lon} is outside India (check the lat/lon order)`);
      }
      if (entry.t !== undefined && (typeof entry.t !== 'string' || !entry.t.trim())) {
        throw new Error(`${w}: t must be a non-empty string`);
      }
      if (key === 'addPlaces' && entry.a !== undefined && (typeof entry.a !== 'string' || !entry.a.trim())) {
        throw new Error(`${w}: a must be a non-empty string`);
      }
    });
  }
}

function normalizeCityOverride(raw) {
  return {
    displayName: raw.displayName?.trim() || null,
    names: raw.names ?? {},
    displayTokens: raw.displayTokens ?? {},
    tokenAliases: raw.tokenAliases ?? {},
    dropTokens: raw.dropTokens ?? [],
    addAreas: raw.addAreas ?? [],
    addPlaces: raw.addPlaces ?? [],
  };
}

/**
 * @returns {{
 *   buckets: Array<object>,
 *   byId: Map<string, object>,
 *   ordered: Array<object>,
 *   aliases: object,
 *   overrides: object,
 *   extract: object,
 *   cityOverrides: Map<string, object>,
 *   indiaBbox: number[],
 *   findBucket: (lat:number, lon:number) => object|null,
 * }}
 */
export function loadConfig({
  citiesPath = DEFAULT_CITIES_PATH,
  overridesPath = DEFAULT_OVERRIDES_PATH,
  extractPath = DEFAULT_EXTRACT_PATH,
  pipelinePath = DEFAULT_PIPELINE_PATH,
  placesPath = DEFAULT_PLACES_PATH,
  brandsPath = DEFAULT_BRANDS_PATH,
  cityOverridesDir = DEFAULT_CITY_OVERRIDES_DIR,
} = {}) {
  const cities = readJson(citiesPath);
  if (!Array.isArray(cities.buckets) || cities.buckets.length === 0) {
    throw new Error('cities.json: "buckets" must be a non-empty array');
  }
  const seen = new Set();
  const buckets = cities.buckets.map((b) => validateBucket(b, seen));

  const indiaBbox = Array.isArray(cities.india_bbox) ? cities.india_bbox : [6, 68, 38, 98];
  const byId = new Map(buckets.map((b) => [b.id, b]));

  const overridesRaw = readJson(overridesPath);
  validateOverrides(overridesRaw);

  const extractRaw = readJson(extractPath);
  validateExtract(extractRaw);

  const pipelineRaw = readJson(pipelinePath);
  validatePipeline(pipelineRaw);

  const placesRaw = readJson(placesPath);
  validatePlaces(placesRaw);

  const brandsRaw = readJson(brandsPath);
  validateBrands(brandsRaw);

  const cityOverrides = new Map();
  if (fs.existsSync(cityOverridesDir)) {
    for (const name of fs.readdirSync(cityOverridesDir).sort()) {
      if (!name.endsWith('.json') || name.startsWith('_')) continue;
      const id = name.slice(0, -5);
      if (!byId.has(id)) {
        throw new Error(`config/cities/${name}: "${id}" is not a bucket in config/cities.json`);
      }
      const raw = readJson(path.join(cityOverridesDir, name));
      validateCityOverride(raw, name, indiaBbox);
      cityOverrides.set(id, normalizeCityOverride(raw));
    }
  }

  // Effective app-facing name: the per-city override, else the default in cities.json.
  for (const b of buckets) {
    const o = cityOverrides.get(b.id);
    b.displayName = o?.displayName ?? b.n;
  }

  // Backwards-compatible merged view: global rules + one block per city override.
  const aliases = {
    global: {
      names: overridesRaw.names ?? {},
      displayTokens: overridesRaw.displayTokens ?? {},
      tokenAliases: overridesRaw.tokenAliases ?? {},
      dropTokens: overridesRaw.dropTokens ?? [],
    },
    cities: Object.fromEntries(
      [...cityOverrides].map(([id, o]) => [
        id,
        {
          names: o.names,
          displayTokens: o.displayTokens,
          tokenAliases: o.tokenAliases,
          dropTokens: o.dropTokens,
        },
      ]),
    ),
  };

  // Metros always win over state fallbacks; within a tier the smallest bbox
  // wins, so a small twin-city box beats the wider metro box around it.
  const area = (b) => (b.bbox[2] - b.bbox[0]) * (b.bbox[3] - b.bbox[1]);
  const ordered = [...buckets].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'metro' ? -1 : 1;
    return area(a) - area(b);
  });

  // v2 city assignment (section 4): a point inside several metro boxes, or
  // within `metroCopyRadiusM` of one, is copied into each; a state fallback
  // only takes points no metro claims.
  const copyRadiusM = pipelineRaw.assignment?.metroCopyRadiusM ?? 2000;
  const findBuckets = (lat, lon) => {
    const metros = [];
    for (let i = 0; i < ordered.length; i += 1) {
      const b = ordered[i];
      if (b.kind !== 'metro') continue;
      if (distanceToBboxM(lat, lon, b.bbox) <= copyRadiusM) metros.push(b);
    }
    if (metros.length > 0) return metros;
    for (let i = 0; i < ordered.length; i += 1) {
      const b = ordered[i];
      if (b.kind === 'state' && insideBbox(lat, lon, b.bbox)) return [b];
    }
    return [];
  };

  const findBucket = (lat, lon) => findBuckets(lat, lon)[0] ?? null;

  return {
    buckets,
    byId,
    ordered,
    aliases,
    overrides: overridesRaw,
    extract: extractRaw,
    pipeline: pipelineRaw,
    places: placesRaw,
    brands: brandsRaw.brands ?? [],
    cityOverrides,
    indiaBbox,
    findBucket,
    findBuckets,
  };
}

/** Approximate distance in metres from a point to a [minLat,minLng,maxLat,maxLng] box. */
function distanceToBboxM(lat, lon, bbox) {
  const [minLat, minLng, maxLat, maxLng] = bbox;
  const dLatDeg = lat < minLat ? minLat - lat : lat > maxLat ? lat - maxLat : 0;
  const dLngDeg = lon < minLng ? minLng - lon : lon > maxLng ? lon - maxLng : 0;
  if (dLatDeg === 0 && dLngDeg === 0) return 0;
  const cosLat = Math.cos(lat * Math.PI / 180);
  const dLatM = dLatDeg * 111320;
  const dLngM = dLngDeg * 111320 * Math.max(0.01, cosLat);
  return Math.sqrt(dLatM * dLatM + dLngM * dLngM);
}



