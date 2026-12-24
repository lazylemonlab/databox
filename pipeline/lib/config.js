/** Loads + validates config/cities.json and config/aliases.json. */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { insideBbox } from './geo.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_CITIES_PATH = path.join(REPO_ROOT, 'config', 'cities.json');
export const DEFAULT_ALIASES_PATH = path.join(REPO_ROOT, 'config', 'aliases.json');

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

/**
 * @returns {{
 *   buckets: Array<object>,
 *   byId: Map<string, object>,
 *   aliases: object,
 *   indiaBbox: number[],
 *   findBucket: (lat:number, lon:number) => object|null,
 * }}
 */
export function loadConfig({ citiesPath = DEFAULT_CITIES_PATH, aliasesPath = DEFAULT_ALIASES_PATH } = {}) {
  const cities = readJson(citiesPath);
  const aliases = readJson(aliasesPath);

  if (!Array.isArray(cities.buckets) || cities.buckets.length === 0) {
    throw new Error('cities.json: "buckets" must be a non-empty array');
  }
  const seen = new Set();
  const buckets = cities.buckets.map((b) => validateBucket(b, seen));

  const indiaBbox = Array.isArray(cities.india_bbox) ? cities.india_bbox : [6, 68, 38, 98];
  const byId = new Map(buckets.map((b) => [b.id, b]));

  // Metros always win over state fallbacks; within a tier the smallest bbox
  // wins, so a small twin-city box beats the wider metro box around it.
  const area = (b) => (b.bbox[2] - b.bbox[0]) * (b.bbox[3] - b.bbox[1]);
  const ordered = [...buckets].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'metro' ? -1 : 1;
    return area(a) - area(b);
  });

  const findBucket = (lat, lon) => {
    for (let i = 0; i < ordered.length; i += 1) {
      if (insideBbox(lat, lon, ordered[i].bbox)) return ordered[i];
    }
    return null;
  };

  return { buckets, byId, aliases, indiaBbox, findBucket, ordered };
}
