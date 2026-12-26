/**
 * `databox validate` - acceptance checks for ./dist/<version>/.
 * Exits non-zero when any check fails.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { REPO_ROOT, loadConfig } from '../lib/config.js';
import { fileExists, sha256Hex, walkFiles } from '../lib/fsutil.js';
import {
  SHARD_SPLIT_THRESHOLD_BYTES,
  dedupeKey,
  makeAliasContext,
  shardKey,
} from '../lib/normalize.js';
import { haversineM, insideBbox, round5 } from '../lib/geo.js';
import { CROSS_TYPE_DEDUPE_RADIUS_M, DEDUPE_RADIUS_M } from '../lib/assemble.js';
import { createLogger, formatInt } from '../lib/log.js';
import { boolFlag, strFlag } from '../lib/cli.js';

const ALLOWED_KEYS = new Set(['k', 'n', 'c', 'a', 'g', 't']);
const FORBIDDEN_SUFFIXES = ['.osm.pbf', '.sqlite', '.sqlite3', '.db', '.duckdb', '.tmp'];

class Checker {
  constructor(log, verbose) {
    this.log = log;
    this.verbose = verbose;
    this.stats = new Map();
    this.samples = new Map();
    this.passed = 0;
    this.failed = 0;
    this.section = '';
  }

  setSection(name) {
    this.section = name;
    if (this.verbose) this.log.info(`\n-- ${name}`);
  }

  ok(cond, name, detail = '') {
    const key = `${this.section} :: ${name}`;
    let s = this.stats.get(key);
    if (!s) {
      s = { pass: 0, fail: 0 };
      this.stats.set(key, s);
    }
    if (cond) {
      s.pass += 1;
      this.passed += 1;
      if (this.verbose) this.log.info(`   PASS ${name}${detail ? ` (${detail})` : ''}`);
      return true;
    }
    s.fail += 1;
    this.failed += 1;
    if (!this.samples.has(key)) this.samples.set(key, []);
    const samples = this.samples.get(key);
    if (samples.length < 3) samples.push(detail);
    return false;
  }

  summary() {
    const failures = [];
    for (const [key, s] of this.stats) {
      if (s.fail > 0) {
        const samples = (this.samples.get(key) ?? []).filter(Boolean);
        failures.push(
          `${key} - ${formatInt(s.fail)} failed${samples.length ? ` (e.g. ${samples.join(' | ')})` : ''}`,
        );
      }
    }
    return failures;
  }
}

function gunzipJson(abs, c, label) {
  const buf = fs.readFileSync(abs);
  let raw;
  try {
    raw = zlib.gunzipSync(buf);
  } catch (err) {
    c.ok(false, 'file is valid gzip', `${label}: ${err.message}`);
    return null;
  }
  c.ok(true, 'file is valid gzip', label);
  try {
    return { value: JSON.parse(raw.toString('utf8')), gzBytes: buf.length };
  } catch (err) {
    c.ok(false, 'file is valid JSON', `${label}: ${err.message}`);
    return null;
  }
}

export async function runValidate(flags) {
  const outDir = path.resolve(strFlag(flags, 'dist', path.join(REPO_ROOT, 'dist')));
  const verbose = boolFlag(flags, 'verbose', false);
  const log = createLogger({ prefix: 'validate' });
  const c = new Checker(log, verbose);
  const config = loadConfig();

  // ---------------------------------------------------------------- manifest
  c.setSection('manifest');
  const manifestPath = path.join(outDir, 'manifest.json');
  if (!fileExists(manifestPath)) {
    log.error(`No manifest.json at ${manifestPath}. Run "npm run build" first.`);
    return { ok: false, passed: 0, failed: 1, failures: ['manifest.json missing'] };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    log.error(`manifest.json is not valid JSON: ${err.message}`);
    return { ok: false, passed: 0, failed: 1, failures: ['manifest.json invalid'] };
  }

  const version = strFlag(flags, 'version', manifest.version);
  c.ok(manifest.schema === 1, 'schema is 1', String(manifest.schema));
  c.ok(
    typeof manifest.version === 'string' && /^[A-Za-z0-9._-]+$/.test(manifest.version),
    'version is a safe path segment',
    String(manifest.version),
  );
  c.ok(manifest.version === version, 'manifest version matches requested version');
  c.ok(Array.isArray(manifest.objects) && manifest.objects.length > 0, 'objects list is non-empty');

  const versionDir = path.join(outDir, version);
  if (!c.ok(fs.existsSync(versionDir), 'version directory exists', versionDir)) {
    return finish(c, log);
  }

  // ----------------------------------------------------------- object hashes
  c.setSection('objects');
  const objectKeys = new Set();
  for (const obj of manifest.objects) {
    const label = obj?.key ?? '(missing key)';
    if (
      !c.ok(
        typeof obj?.key === 'string' && obj.key.startsWith(`${version}/`),
        'key lives under the version dir',
        label,
      )
    ) {
      continue;
    }
    if (!c.ok(!objectKeys.has(obj.key), 'key is unique', label)) continue;
    objectKeys.add(obj.key);
    const abs = path.join(outDir, ...obj.key.split('/'));
    if (!c.ok(fileExists(abs), 'file exists', label)) continue;
    const buf = fs.readFileSync(abs);
    c.ok(buf.length === obj.bytes, 'byte size matches manifest', `${label} (${buf.length} vs ${obj.bytes})`);
    c.ok(sha256Hex(buf) === obj.sha256, 'sha256 matches manifest', label);
    c.ok(obj.encoding === 'gzip', 'object encoding is gzip', label);
  }

  // -------------------------------------------------------------- stray files
  c.setSection('layout');
  const versionFiles = walkFiles(versionDir).map((p) => `${version}/${p}`);
  const stray = versionFiles.filter((f) => !objectKeys.has(f));
  c.ok(stray.length === 0, 'no unlisted files in version dir', stray.slice(0, 5).join(', '));
  const distFiles = walkFiles(outDir);
  const forbidden = distFiles.filter((f) =>
    FORBIDDEN_SUFFIXES.some((s) => f.toLowerCase().endsWith(s)),
  );
  c.ok(forbidden.length === 0, 'no raw pbf / database artifacts in dist', forbidden.slice(0, 5).join(', '));

  // -------------------------------------------------------------- cities.json
  c.setSection('cities.json');
  const citiesKey = manifest.cities_file ?? `${version}/cities.json`;
  const citiesAbs = path.join(outDir, ...citiesKey.split('/'));
  let cities = [];
  if (c.ok(fileExists(citiesAbs), 'cities.json exists', citiesKey)) {
    const parsed = gunzipJson(citiesAbs, c, citiesKey);
    if (parsed) cities = parsed.value;
  }
  c.ok(Array.isArray(cities) && cities.length > 0, 'cities.json is a non-empty array');
  if (!Array.isArray(cities)) return finish(c, log);

  const seenCityIds = new Set();
  const allAreaNames = new Set();
  const parentChecks = [];
  let totalAreas = 0;
  let totalPlaces = 0;

  for (const city of cities) {
    c.setSection(`city:${city?.id}`);
    if (!c.ok(typeof city?.id === 'string' && city.id.length > 0, 'id is a non-empty string')) continue;
    if (!c.ok(!seenCityIds.has(city.id), 'id is unique', city.id)) continue;
    seenCityIds.add(city.id);

    const bucket = config.byId.get(city.id);
    c.ok(!!bucket, 'id exists in config/cities.json', city.id);
    if (bucket) {
      const expectedName = bucket.displayName ?? bucket.n;
      c.ok(expectedName === city.n, 'display name matches config', `${city.n} vs ${expectedName}`);
      c.ok(
        Array.isArray(city.bbox) && JSON.stringify(city.bbox) === JSON.stringify(bucket.bbox),
        'bbox matches config',
        JSON.stringify(city.bbox),
      );
    }
    c.ok(typeof city.n === 'string' && city.n.trim().length > 0, 'display name present');
    c.ok(Array.isArray(city.bbox) && city.bbox.length === 4, 'bbox is [minLat,minLng,maxLat,maxLng]');
    const splitList = Array.isArray(city.split) ? city.split : [];
    c.ok(Array.isArray(city.split), 'split is an array');
    for (const s of splitList) {
      c.ok(typeof s === 'string' && s.length === 2, 'split entry is 2 chars', String(s));
    }
    const splitSet = new Set(splitList);

    // ---- shard layout
    const prefix = `${version}/${city.id}/`;
    const cityFiles = versionFiles.filter((f) => f.startsWith(prefix));
    c.ok(cityFiles.length > 0, 'city has shard files', city.id);

    const twoChar = new Map();
    const threeChar = new Map();
    for (const f of cityFiles) {
      const rel = f.slice(prefix.length);
      const parts = rel.split('/');
      if (parts.length === 1 && parts[0].endsWith('.json')) {
        twoChar.set(parts[0].slice(0, -5), f);
      } else if (parts.length === 2 && parts[1].endsWith('.json')) {
        const k2 = parts[0];
        if (!threeChar.has(k2)) threeChar.set(k2, new Map());
        threeChar.get(k2).set(parts[1].slice(0, -5), f);
      } else {
        c.ok(false, 'shard path is <city>/<2>.json or <city>/<2>/<3>.json', rel);
      }
    }

    for (const k2 of splitSet) {
      c.ok(!twoChar.has(k2), 'split 2-char shard file is absent', `${city.id}/${k2}.json`);
      const subs = threeChar.get(k2);
      c.ok(!!subs && subs.size > 0, 'split 2-char shard has 3-char children', `${city.id}/${k2}/`);
    }
    for (const k2 of twoChar.keys()) {
      c.ok(!splitSet.has(k2), 'non-split 2-char shard is not listed in split', k2);
      c.ok(!threeChar.has(k2), 'non-split 2-char shard has no children', k2);
    }
    for (const k2 of threeChar.keys()) {
      c.ok(splitSet.has(k2), '3-char children belong to a split 2-char shard', k2);
    }

    // ---- shard content
    const ctx = makeAliasContext(config.aliases, city.id);
    const byKeyKind = new Map();
    let cityRecords = 0;
    let cityAreas = 0;
    let cityPlaces = 0;

    const handleFile = (file, expectTwoChar, expectThreeChar) => {
      const parsed = gunzipJson(path.join(outDir, ...file.split('/')), c, file);
      if (!parsed) return;
      const { value: records, gzBytes } = parsed;
      if (!c.ok(Array.isArray(records) && records.length > 0, 'shard is a non-empty JSON array', file)) {
        return;
      }
      c.ok(
        gzBytes <= SHARD_SPLIT_THRESHOLD_BYTES || !!expectThreeChar,
        'non-split shard is <= 60 KB gzipped',
        `${file} (${gzBytes} bytes)`,
      );

      for (const rec of records) {
        cityRecords += 1;
        if (!c.ok(rec && typeof rec === 'object' && !Array.isArray(rec), 'record is an object', file)) {
          continue;
        }
        const unknown = Object.keys(rec).filter((k) => !ALLOWED_KEYS.has(k));
        c.ok(unknown.length === 0, 'record has only allowed keys', `${file}: ${unknown.join(',')}`);
        c.ok(rec.k === 'a' || rec.k === 'p', 'k is "a" or "p"', `${file}: ${rec.k}`);
        c.ok(typeof rec.n === 'string' && rec.n.trim().length > 0, 'n is a non-empty string', file);
        c.ok(rec.c === city.id, 'c matches the folder', `${file}: ${rec.c}`);
        c.ok(typeof rec.t === 'string' && rec.t.length > 0, 't (source tag) present', `${file}: ${rec.t}`);

        const g = rec.g;
        const gOk =
          Array.isArray(g) &&
          g.length === 2 &&
          typeof g[0] === 'number' &&
          typeof g[1] === 'number' &&
          Number.isFinite(g[0]) &&
          Number.isFinite(g[1]);
        c.ok(gOk, 'g is [lat, lon]', file);
        if (!gOk) continue;
        c.ok(insideBbox(g[0], g[1], config.indiaBbox), 'coordinate inside India bbox', `${file}: ${g.join(',')}`);
        c.ok(
          round5(g[0]) === g[0] && round5(g[1]) === g[1],
          'coordinate rounded to 5 decimals',
          `${file}: ${g.join(',')}`,
        );

        if (rec.k === 'p') {
          c.ok(
            typeof rec.a === 'string' && rec.a.trim().length > 0,
            'place carries a parent area in "a"',
            `${file}: ${rec.n}`,
          );
          cityPlaces += 1;
          if (typeof rec.a === 'string' && rec.a.length > 0) {
            parentChecks.push({ cityId: city.id, cityName: city.n, parent: rec.a });
          }
        } else if (rec.k === 'a') {
          c.ok(rec.a === undefined, 'area has no parent area field', `${file}: ${rec.n}`);
          cityAreas += 1;
          if (typeof rec.n === 'string') allAreaNames.add(rec.n);
        }

        if (typeof rec.n === 'string') {
          if (expectTwoChar) {
            c.ok(
              shardKey(rec.n, 2) === expectTwoChar,
              'name maps to its 2-char shard',
              `${rec.n} -> ${expectTwoChar}`,
            );
          }
          if (expectThreeChar) {
            c.ok(
              shardKey(rec.n, 3) === expectThreeChar,
              'name maps to its 3-char shard',
              `${rec.n} -> ${expectThreeChar}`,
            );
          }
          const dk = `${rec.k}|${dedupeKey(rec.n, ctx)}`;
          let list = byKeyKind.get(dk);
          if (!list) {
            list = [];
            byKeyKind.set(dk, list);
          }
          list.push({ n: rec.n, lat: g[0], lon: g[1], t: rec.t });
        }
      }
    };

    for (const [k2, file] of twoChar) handleFile(file, k2, null);
    for (const [, subs] of threeChar) {
      for (const [k3, file] of subs) handleFile(file, null, k3);
    }

    // ---- parent area referential integrity (checked after the loop, because
    // the 5 km parent rule is global: a place in one bucket may legitimately
    // inherit an area that lives in a neighbouring bucket).

    // ---- dedupe invariant: same kind + same normalised name must stay apart
    // (same source type: DEDUPE_RADIUS_M, different source type: wider radius)
    let dupPairs = 0;
    for (const list of byKeyKind.values()) {
      if (list.length < 2) continue;
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          const d = haversineM(list[i].lat, list[i].lon, list[j].lat, list[j].lon);
          const radius = list[i].t === list[j].t ? DEDUPE_RADIUS_M : CROSS_TYPE_DEDUPE_RADIUS_M;
          if (d <= radius) {
            dupPairs += 1;
            c.ok(
              false,
              'no same-name duplicates inside the dedupe radius',
              `${city.id}: ${list[i].n} / ${list[j].n} @ ${d.toFixed(0)} m`,
            );
          }
        }
      }
    }
    if (dupPairs === 0) c.ok(true, 'no same-name duplicates inside the dedupe radius', city.id);

    // ---- per-city counts
    const manifestCity = manifest.per_city?.[city.id];
    if (manifestCity) {
      c.ok(
        manifestCity.records === cityRecords,
        'record count matches manifest',
        `${city.id}: ${cityRecords} vs ${manifestCity.records}`,
      );
      c.ok(manifestCity.areas === cityAreas, 'area count matches manifest', `${city.id}: ${cityAreas}`);
      c.ok(manifestCity.places === cityPlaces, 'place count matches manifest', `${city.id}: ${cityPlaces}`);
    }

    totalAreas += cityAreas;
    totalPlaces += cityPlaces;
    if (verbose) {
      log.info(
        `   ${city.id}: ${formatInt(cityRecords)} records ` +
          `(${formatInt(cityAreas)} areas, ${formatInt(cityPlaces)} places)`,
      );
    }
  }

  // ------------------------------------------------------------ manifest math
  c.setSection('parents');
  for (const check of parentChecks) {
    c.ok(
      allAreaNames.has(check.parent) || check.parent === check.cityName,
      'parent area exists in the dataset (or is the bucket fallback)',
      `${check.cityId}: ${check.parent}`,
    );
  }

  c.setSection('counts');
  const counts = manifest.counts ?? {};
  c.ok(
    counts.records === totalAreas + totalPlaces,
    'total records match manifest',
    `${totalAreas + totalPlaces} vs ${counts.records}`,
  );
  c.ok(counts.areas === totalAreas, 'total areas match manifest', `${totalAreas} vs ${counts.areas}`);
  c.ok(counts.places === totalPlaces, 'total places match manifest', `${totalPlaces} vs ${counts.places}`);
  c.ok(counts.buckets === cities.length, 'bucket count matches manifest', `${cities.length} vs ${counts.buckets}`);
  c.ok(counts.objects === manifest.objects.length, 'object count matches manifest');

  log.info(
    `checked ${formatInt(cities.length)} buckets, ${formatInt(totalAreas)} areas, ` +
      `${formatInt(totalPlaces)} places, ${formatInt(manifest.objects.length)} objects`,
  );

  return finish(c, log);
}

function finish(c, log) {
  const failures = c.summary();
  if (failures.length === 0) {
    log.step(`PASS - ${formatInt(c.passed)} checks passed`);
    return { ok: true, passed: c.passed, failed: 0, failures: [] };
  }
  log.error(`FAIL - ${formatInt(c.failed)} check(s) failed, ${formatInt(c.passed)} passed`);
  for (const line of failures) log.error(`  - ${line}`);
  return { ok: false, passed: c.passed, failed: c.failed, failures };
}
