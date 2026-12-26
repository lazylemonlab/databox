/**
 * Shard writer: turns assembled records into the published file layout.
 *
 *   manifest.json
 *   <version>/cities.json
 *   <version>/<city>/<2-char>.json            gzipped JSON array
 *   <version>/<city>/<2-char>/<3-char>.json   only when the 2-char shard
 *                                             exceeds 60 KB gzipped
 */

import path from 'node:path';
import zlib from 'node:zlib';
import {
  SHARD_KEY_LEN,
  SHARD_SPLIT_KEY_LEN,
  SHARD_SPLIT_THRESHOLD_BYTES,
  normalizeName,
  shardKey,
} from './normalize.js';
import { ensureDir, rmrf, sha256Hex, writeFileEnsured } from './fsutil.js';

export const MANIFEST_SCHEMA = 1;

/** Deterministic, human-friendly ordering inside a shard. */
export function compareRecords(a, b) {
  const na = normalizeName(a.n);
  const nb = normalizeName(b.n);
  if (na !== nb) return na < nb ? -1 : 1;
  if (a.k !== b.k) return a.k < b.k ? -1 : 1;
  if (a.n !== b.n) return a.n < b.n ? -1 : 1;
  if (a.g[0] !== b.g[0]) return a.g[0] - b.g[0];
  return a.g[1] - b.g[1];
}

export function gzipJson(records) {
  const raw = Buffer.from(JSON.stringify(records), 'utf8');
  const gz = zlib.gzipSync(raw, { level: zlib.constants.Z_BEST_COMPRESSION });
  return { raw, gz };
}

/**
 * Build the shard files for one city.
 * @returns {{files: Array<{relPath:string, gz:Buffer, sha256:string, records:number}>, split: string[]}}
 */
export function buildCityFiles({ cityId, records, threshold = SHARD_SPLIT_THRESHOLD_BYTES }) {
  const buckets = new Map();
  for (const rec of records) {
    const k2 = shardKey(rec.n, SHARD_KEY_LEN);
    let list = buckets.get(k2);
    if (!list) {
      list = [];
      buckets.set(k2, list);
    }
    list.push(rec);
  }

  const files = [];
  const split = [];
  for (const k2 of [...buckets.keys()].sort()) {
    const list = buckets.get(k2).sort(compareRecords);
    const { gz } = gzipJson(list);
    if (gz.length > threshold) {
      const sub = new Map();
      for (const rec of list) {
        const k3 = shardKey(rec.n, SHARD_SPLIT_KEY_LEN);
        let subList = sub.get(k3);
        if (!subList) {
          subList = [];
          sub.set(k3, subList);
        }
        subList.push(rec);
      }
      split.push(k2);
      for (const k3 of [...sub.keys()].sort()) {
        const subList = sub.get(k3);
        const gzSub = gzipJson(subList).gz;
        files.push({
          relPath: `${cityId}/${k2}/${k3}.json`,
          gz: gzSub,
          sha256: sha256Hex(gzSub),
          records: subList.length,
        });
      }
    } else {
      files.push({
        relPath: `${cityId}/${k2}.json`,
        gz,
        sha256: sha256Hex(gz),
        records: list.length,
      });
    }
  }
  return { files, split };
}

/**
 * Write the whole version directory plus the root manifest.
 *
 * @param {object} opts
 * @param {string} opts.outDir      e.g. ./dist
 * @param {string} opts.version     e.g. v2026-12
 * @param {Array<object>} opts.records
 * @param {object} opts.config      loadConfig() result
 * @param {string[]} opts.cityIds   buckets that were built (sorted)
 * @param {object} opts.source      { pbf, bytes, sha256 }
 * @param {string|null} [opts.cityFilter] set when only one bucket was built
 * @returns {{manifestPath:string, manifest:object, objects:Array<object>}}
 */
export function writeVersion({
  outDir,
  version,
  records,
  config,
  cityIds,
  source,
  cityFilter = null,
  log = null,
}) {
  const versionDir = path.join(outDir, version);
  rmrf(versionDir);
  ensureDir(versionDir);

  const byCity = new Map(cityIds.map((id) => [id, []]));
  for (const rec of records) {
    const list = byCity.get(rec.c);
    if (list) list.push(rec);
  }

  const objects = [];
  const cityEntries = [];
  const perCityCounts = {};

  // Keep config order so cities.json reads naturally.
  const orderedIds = config.buckets.map((b) => b.id).filter((id) => byCity.has(id));

  for (const cityId of orderedIds) {
    const bucket = config.byId.get(cityId);
    const cityRecords = byCity.get(cityId) ?? [];
    const { files, split } = buildCityFiles({ cityId, records: cityRecords });
    for (const file of files) {
      const abs = path.join(versionDir, file.relPath);
      ensureDir(path.dirname(abs));
      writeFileEnsured(abs, file.gz);
      objects.push({
        key: `${version}/${file.relPath}`,
        sha256: file.sha256,
        bytes: file.gz.length,
        encoding: 'gzip',
        records: file.records,
      });
    }
    cityEntries.push({ id: bucket.id, n: bucket.displayName ?? bucket.n, bbox: bucket.bbox, split });
    perCityCounts[cityId] = {
      records: cityRecords.length,
      shards: files.length,
      areas: cityRecords.filter((r) => r.k === 'a').length,
      places: cityRecords.filter((r) => r.k === 'p').length,
      split,
    };
    log?.info(`  ${cityId}: ${cityRecords.length} records in ${files.length} shard(s)`);
  }

  const citiesGz = gzipJson(cityEntries).gz;
  const citiesKey = `${version}/cities.json`;
  writeFileEnsured(path.join(outDir, citiesKey), citiesGz);
  objects.push({
    key: citiesKey,
    sha256: sha256Hex(citiesGz),
    bytes: citiesGz.length,
    encoding: 'gzip',
    records: cityEntries.length,
  });

  objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const areas = records.filter((r) => r.k === 'a').length;
  const manifest = {
    schema: MANIFEST_SCHEMA,
    version,
    generated_at: new Date().toISOString(),
    source,
    // A partial build (--city) must never be published as the whole dataset;
    // the uploader refuses to sync it unless explicitly forced.
    partial: Boolean(cityFilter),
    city_filter: cityFilter ?? null,
    cities_file: citiesKey,
    counts: {
      buckets: cityEntries.length,
      areas,
      places: records.length - areas,
      records: records.length,
      objects: objects.length,
    },
    per_city: perCityCounts,
    objects,
  };

  const manifestPath = path.join(outDir, 'manifest.json');
  writeFileEnsured(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  return { manifestPath, manifest, objects };
}
