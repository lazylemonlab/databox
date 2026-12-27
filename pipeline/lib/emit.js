/**
 * Release writer for databox v2.
 *
 * One file per city replaces the two-letter shards:
 *
 *   latest.json                    {"schema":2,"release":"...","index":"r/<release>/index.json"}
 *   r/<release>/index.json         city list + tokenAliases + per-city file pointer
 *   f/<city>-<hash8>.json          ALL records of one city (gzipped JSON)
 *
 * City files are sorted deterministically and carry no timestamps, so the same
 * input always produces the same bytes (and therefore the same hash in the
 * file name).
 */

import path from 'node:path';
import zlib from 'node:zlib';
import { ensureDir, rmrf, sha256Hex, writeFileEnsured } from './fsutil.js';
import { normalizeName } from './normalize.js';
import { round5 } from './geo.js';

export const RELEASE_SCHEMA = 2;
export const MAX_CITY_DECODED_BYTES = 8 * 1024 * 1024;
export const ATTRIBUTION =
  '© OpenStreetMap contributors, ODbL 1.0 — https://www.openstreetmap.org/copyright';

/** Deterministic ordering inside a city file. */
export function compareRecords(a, b) {
  const na = normalizeName(a.n);
  const nb = normalizeName(b.n);
  if (na !== nb) return na < nb ? -1 : 1;
  if (a.k !== b.k) return a.k < b.k ? -1 : 1;
  if (a.n !== b.n) return a.n < b.n ? -1 : 1;
  if (a.g[0] !== b.g[0]) return a.g[0] - b.g[0];
  return a.g[1] - b.g[1];
}

export function gzipJson(value) {
  const raw = Buffer.from(JSON.stringify(value), 'utf8');
  const gz = zlib.gzipSync(raw, { level: zlib.constants.Z_BEST_COMPRESSION });
  return { raw, gz };
}

/** Release id default: UTC date + counter suffix, e.g. 2026-12-26-1. */
export function defaultRelease(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}-1`;
}

/**
 * City center (section 4): the middle of the densest 1 km cell of records.
 * Falls back to the bbox middle when there are no records.
 */
export function cityCenter(records, bbox, cellM = 1000) {
  const [minLat, minLng, maxLat, maxLng] = bbox;
  const fallback = [round5((minLat + maxLat) / 2), round5((minLng + maxLng) / 2)];
  if (!records || records.length === 0) return fallback;
  const cellDeg = cellM / 111320;
  const counts = new Map();
  let best = null;
  for (const r of records) {
    const cy = Math.floor(r.g[0] / cellDeg);
    const cosLat = Math.max(0.01, Math.cos((r.g[0] * Math.PI) / 180));
    const cx = Math.floor((r.g[1] * cosLat) / cellDeg);
    const key = `${cy}:${cx}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (!best || n > best.n || (n === best.n && key < best.key)) best = { key, n, cy, cx };
  }
  if (!best) return fallback;
  const lat = (best.cy + 0.5) * cellDeg;
  const lon = ((best.cx + 0.5) * cellDeg) / Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  return [round5(lat), round5(lon)];
}

/**
 * Keep a city payload under the decoded size cap by dropping its lowest-`s`
 * places (section 8: "if one is too big, drop its lowest-scored places").
 * Binary search on how many places to drop, so it costs a handful of gzips.
 */
function fitCityPayload(cityId, list) {
  const build = (records) => {
    const payload = { schema: RELEASE_SCHEMA, city: cityId, records };
    const { raw, gz } = gzipJson(payload);
    return { records, payload, raw, gz };
  };
  const full = build(list);
  if (full.raw.length <= MAX_CITY_DECODED_BYTES) return { ...full, dropped: 0 };

  const places = list
    .filter((r) => r.k === 'p')
    .sort(
      (a, b) =>
        a.s - b.s ||
        (a.n < b.n ? -1 : a.n > b.n ? 1 : 0) ||
        a.g[0] - b.g[0] ||
        a.g[1] - b.g[1],
    );
  let lo = 1;
  let hi = places.length;
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const dropped = new Set(places.slice(0, mid));
    const built = build(list.filter((r) => !dropped.has(r)));
    if (built.raw.length <= MAX_CITY_DECODED_BYTES) {
      best = { ...built, dropped: mid };
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (!best) {
    throw new Error(
      `city "${cityId}" decodes to more than ${MAX_CITY_DECODED_BYTES} bytes even with every place dropped`,
    );
  }
  return best;
}

/**
 * Write the whole v2 release under `outDir` (latest.json, r/<release>/index.json
 * and one gzipped file per city in f/).
 *
 * @returns {{release:string, latest:object, index:object, indexRel:string,
 *   files:Array<object>, counts:object, perCity:object}}
 */
export function writeRelease({
  outDir,
  release,
  records,
  config,
  source = null,
  cityFilter = null,
  log = null,
}) {
  if (!/^[A-Za-z0-9._-]+$/.test(release)) {
    throw new Error(`Invalid release id "${release}" (allowed: letters, digits, . _ -)`);
  }

  const byCity = new Map();
  for (const rec of records) {
    let list = byCity.get(rec.c);
    if (!list) {
      list = [];
      byCity.set(rec.c, list);
    }
    list.push(rec);
  }

  const fDir = path.join(outDir, 'f');
  rmrf(fDir);
  ensureDir(fDir);

  const orderedIds = config.buckets.map((b) => b.id).filter((id) => byCity.has(id));
  const cities = [];
  const files = [];
  const perCity = {};
  let maxDecoded = 0;
  let maxDecodedCity = null;
  let droppedForSize = 0;

  for (const cityId of orderedIds) {
    const bucket = config.byId.get(cityId);
    const sorted = byCity.get(cityId).sort(compareRecords);
    const fitted = fitCityPayload(cityId, sorted);
    const list = fitted.records;
    const { raw, gz } = fitted;
    if (fitted.dropped > 0) {
      droppedForSize += fitted.dropped;
      log?.info(`  ${cityId}: dropped ${fitted.dropped} lowest-scored place(s) to fit ${MAX_CITY_DECODED_BYTES} B`);
    }
    const sha256 = sha256Hex(gz);
    const file = `f/${cityId}-${sha256.slice(0, 8)}.json`;
    writeFileEnsured(path.join(outDir, ...file.split('/')), gz);

    const [minLat, minLng, maxLat, maxLng] = bucket.bbox;
    cities.push({
      id: cityId,
      name: bucket.displayName ?? bucket.n,
      bbox: bucket.bbox,
      center: cityCenter(list, bucket.bbox, config.pipeline?.assignment?.centerCellM ?? 1000),
      file,
      bytes: gz.length,
      count: list.length,
      sha256,
    });
    files.push({ file, bytes: gz.length, decoded: raw.length, count: list.length, sha256 });
    if (raw.length > maxDecoded) {
      maxDecoded = raw.length;
      maxDecodedCity = cityId;
    }
    perCity[cityId] = {
      records: list.length,
      areas: list.filter((r) => r.k === 'a').length,
      places: list.filter((r) => r.k === 'p').length,
      droppedForSize: fitted.dropped,
      bytes: gz.length,
      decoded: raw.length,
    };
    log?.info(`  ${cityId}: ${list.length} records -> ${file} (${gz.length} B gz, ${raw.length} B raw)`);
  }

  const tokenAliases = config.aliases?.global?.tokenAliases ?? {};
  const indexRel = `r/${release}/index.json`;
  const index = {
    schema: RELEASE_SCHEMA,
    release,
    attribution: ATTRIBUTION,
    partial: Boolean(cityFilter),
    city_filter: cityFilter ?? null,
    tokenAliases,
    cities,
  };
  writeFileEnsured(path.join(outDir, ...indexRel.split('/')), `${JSON.stringify(index, null, 2)}\n`);

  const latest = { schema: RELEASE_SCHEMA, release, index: indexRel };
  writeFileEnsured(path.join(outDir, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`);

  const written = Object.values(perCity).reduce(
    (acc, c) => ({ records: acc.records + c.records, areas: acc.areas + c.areas }),
    { records: 0, areas: 0 },
  );
  return {
    release,
    latest,
    index,
    indexRel,
    files,
    counts: {
      buckets: cities.length,
      areas: written.areas,
      places: written.records - written.areas,
      records: written.records,
      files: files.length,
      maxDecodedBytes: maxDecoded,
      maxDecodedCity,
      droppedForSize,
    },
    perCity,
    source,
    cityFilter,
  };
}
