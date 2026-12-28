/**
 * `databox validate` - acceptance checks for the v2 release under ./dist.
 * Exits non-zero when any check fails.
 *
 * Layout checked:
 *   latest.json
 *   r/<release>/index.json
 *   f/<city>-<hash8>.json  (gzipped {schema, city, records})
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { REPO_ROOT, loadConfig } from '../lib/config.js';
import { fileExists, sha256Hex, walkFiles } from '../lib/fsutil.js';
import { dedupeKey, fold, makeAliasContext, normalizeName } from '../lib/normalize.js';
import { haversineM, insideBbox, round5 } from '../lib/geo.js';
import { FINAL_DUPLICATE_RADIUS_M } from '../lib/assemble.js';
import { parseParent } from '../lib/parents.js';
import { MAX_CITY_DECODED_BYTES, RELEASE_SCHEMA } from '../lib/emit.js';
import { createLogger, formatInt } from '../lib/log.js';
import { boolFlag, strFlag } from '../lib/cli.js';

const ALLOWED_KEYS = new Set(['k', 'n', 'c', 'a', 'g', 'x', 's']);
const FORBIDDEN_SUFFIXES = ['.osm.pbf', '.sqlite', '.sqlite3', '.db', '.duckdb', '.tmp'];

function hasNonLatinLetter(s) {
  for (const ch of s) {
    if (/\p{L}/u.test(ch) && !/\p{Script=Latin}/u.test(ch)) return true;
  }
  return false;
}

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

function readJson(abs) {
  return JSON.parse(fs.readFileSync(abs, 'utf8'));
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

export async function runValidate(flags) {
  const outDir = path.resolve(strFlag(flags, 'dist', path.join(REPO_ROOT, 'dist')));
  const verbose = boolFlag(flags, 'verbose', false);
  const log = createLogger({ prefix: 'validate' });
  const c = new Checker(log, verbose);
  const config = loadConfig();

  // ------------------------------------------------------------- latest.json
  c.setSection('latest');
  const latestPath = path.join(outDir, 'latest.json');
  if (!fileExists(latestPath)) {
    log.error(`No latest.json at ${latestPath}. Run "npm run build" first.`);
    return { ok: false, passed: 0, failed: 1, failures: ['latest.json missing'] };
  }
  let latest;
  try {
    latest = readJson(latestPath);
  } catch (err) {
    log.error(`latest.json is not valid JSON: ${err.message}`);
    return { ok: false, passed: 0, failed: 1, failures: ['latest.json invalid'] };
  }
  const release = strFlag(flags, 'release', latest.release);
  c.ok(latest.schema === RELEASE_SCHEMA, `latest schema is ${RELEASE_SCHEMA}`, String(latest.schema));
  c.ok(
    typeof latest.release === 'string' && /^[A-Za-z0-9._-]+$/.test(latest.release),
    'release id is a safe path segment',
    String(latest.release),
  );
  c.ok(latest.release === release, 'latest release matches requested release');
  c.ok(
    latest.index === `r/${release}/index.json`,
    'latest points at r/<release>/index.json',
    String(latest.index),
  );

  // --------------------------------------------------------------- index.json
  c.setSection('index');
  const indexAbs = path.join(outDir, ...String(latest.index ?? '').split('/'));
  if (!c.ok(fileExists(indexAbs), 'index.json exists', latest.index)) {
    return finish(c, log);
  }
  let index;
  try {
    index = readJson(indexAbs);
  } catch (err) {
    c.ok(false, 'index.json is valid JSON', err.message);
    return finish(c, log);
  }
  c.ok(index.schema === RELEASE_SCHEMA, `index schema is ${RELEASE_SCHEMA}`, String(index.schema));
  c.ok(index.release === release, 'index release matches latest', String(index.release));
  c.ok(
    typeof index.attribution === 'string' && index.attribution.trim().length > 0,
    'attribution present',
  );
  c.ok(
    index.tokenAliases && typeof index.tokenAliases === 'object' && !Array.isArray(index.tokenAliases),
    'tokenAliases is an object',
  );
  c.ok(Array.isArray(index.cities) && index.cities.length > 0, 'cities is a non-empty array');
  if (!Array.isArray(index.cities)) return finish(c, log);

  const referencedFiles = new Set();
  const seenIds = new Set();
  let totalAreas = 0;
  let totalPlaces = 0;

  const placeSuffixRe = (() => {
    const suffixes = config.pipeline?.nameRule?.placeSuffixes ?? [];
    const parts = suffixes.filter(Boolean).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'));
    return parts.length > 0 ? new RegExp(`^(.+?)\\s+(?:${parts.join('|')})$`, 'i') : null;
  })();
  const baseRadiusM = config.pipeline?.nameRule?.baseRadiusM ?? 3000;

  for (const city of index.cities) {
    c.setSection(`city:${city?.id}`);
    if (!c.ok(typeof city?.id === 'string' && city.id.length > 0, 'id is a non-empty string')) continue;
    if (!c.ok(!seenIds.has(city.id), 'id is unique', city.id)) continue;
    seenIds.add(city.id);

    const bucket = config.byId.get(city.id);
    c.ok(!!bucket, 'id exists in config/cities.json', city.id);
    if (bucket) {
      const expectedName = bucket.displayName ?? bucket.n;
      c.ok(expectedName === city.name, 'display name matches config', `${city.name} vs ${expectedName}`);
      c.ok(
        Array.isArray(city.bbox) && JSON.stringify(city.bbox) === JSON.stringify(bucket.bbox),
        'bbox matches config',
        JSON.stringify(city.bbox),
      );
    }
    c.ok(typeof city.name === 'string' && city.name.trim().length > 0, 'display name present');
    c.ok(Array.isArray(city.bbox) && city.bbox.length === 4, 'bbox is [minLat,minLng,maxLat,maxLng]');
    c.ok(
      Array.isArray(city.center) && city.center.length === 2 &&
        city.center.every((n) => typeof n === 'number' && Number.isFinite(n)),
      'center is [lat, lon]',
    );
    c.ok(typeof city.count === 'number' && city.count >= 0, 'count is a number');

    // ---- city file
    if (!c.ok(typeof city.file === 'string' && city.file.startsWith('f/'), 'file lives under f/', String(city.file))) {
      continue;
    }
    referencedFiles.add(city.file);
    const abs = path.join(outDir, ...city.file.split('/'));
    if (!c.ok(fileExists(abs), 'file exists', city.file)) continue;
    const buf = fs.readFileSync(abs);
    c.ok(buf.length === city.bytes, 'byte size matches index', `${city.file} (${buf.length} vs ${city.bytes})`);
    c.ok(sha256Hex(buf) === city.sha256, 'sha256 matches index', city.file);

    let raw;
    try {
      raw = zlib.gunzipSync(buf);
    } catch (err) {
      c.ok(false, 'file is valid gzip', `${city.file}: ${err.message}`);
      continue;
    }
    c.ok(raw.length <= MAX_CITY_DECODED_BYTES, `decoded size <= ${MAX_CITY_DECODED_BYTES} B`, `${city.file} (${raw.length})`);
    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch (err) {
      c.ok(false, 'file is valid JSON', `${city.file}: ${err.message}`);
      continue;
    }
    c.ok(payload.schema === RELEASE_SCHEMA, `city file schema is ${RELEASE_SCHEMA}`, String(payload.schema));
    c.ok(payload.city === city.id, 'city file id matches index', `${payload.city} vs ${city.id}`);
    if (!c.ok(Array.isArray(payload.records), 'records is an array', city.file)) continue;
    c.ok(payload.records.length === city.count, 'record count matches index', `${payload.records.length} vs ${city.count}`);

    const ctx = makeAliasContext(config.aliases, city.id);
    const cityNameNorm = normalizeName(city.name);
    const byKeyKind = new Map();
    const cityAreaByName = new Map();
    const parentChecks = [];
    let cityAreas = 0;
    let cityPlaces = 0;

    for (const rec of payload.records) {
      if (!c.ok(rec && typeof rec === 'object' && !Array.isArray(rec), 'record is an object', city.file)) continue;
      const unknown = Object.keys(rec).filter((k) => !ALLOWED_KEYS.has(k));
      c.ok(unknown.length === 0, 'record has only allowed keys', `${city.file}: ${unknown.join(',')}`);
      c.ok(rec.k === 'a' || rec.k === 'p', 'k is "a" or "p"', `${city.file}: ${rec.k}`);
      c.ok(typeof rec.n === 'string' && rec.n.trim().length > 0, 'n is a non-empty string', city.file);
      c.ok(rec.c === city.id, 'c matches the city file', `${city.file}: ${rec.c}`);
      c.ok(Number.isInteger(rec.s) && rec.s >= 0 && rec.s <= 100, 's is an integer 0-100', `${city.file}: ${rec.s}`);

      if (typeof rec.n === 'string') {
        c.ok(!hasNonLatinLetter(rec.n), 'n is Latin (English-only)', `${city.file}: ${rec.n}`);
        c.ok(normalizeName(rec.n) !== cityNameNorm, 'record is not named as its city', `${city.file}: ${rec.n}`);
      }
      if (rec.x !== undefined) {
        const xOk = Array.isArray(rec.x) && rec.x.every((v) => typeof v === 'string' && v.trim().length > 0);
        c.ok(xOk, 'x is an array of non-empty strings', `${city.file}: ${rec.n}`);
        if (xOk) c.ok(rec.x.every((v) => !hasNonLatinLetter(v)), 'x is Latin (English-only)', `${city.file}: ${rec.n}`);
      }

      const g = rec.g;
      const gOk = Array.isArray(g) && g.length === 2 && typeof g[0] === 'number' && typeof g[1] === 'number' && Number.isFinite(g[0]) && Number.isFinite(g[1]);
      c.ok(gOk, 'g is [lat, lon]', city.file);
      if (!gOk) continue;
      c.ok(insideBbox(g[0], g[1], config.indiaBbox), 'coordinate inside India bbox', `${city.file}: ${g.join(',')}`);
      c.ok(round5(g[0]) === g[0] && round5(g[1]) === g[1], 'coordinate rounded to 5 decimals', `${city.file}: ${g.join(',')}`);

      if (rec.k === 'p') {
        c.ok(typeof rec.a === 'string' && rec.a.trim().length > 0, 'place carries a parent in "a"', `${city.file}: ${rec.n}`);
        cityPlaces += 1;
      } else {
        // §11: a major locality has no `a`; every other area carries one.
        c.ok(
          rec.a === undefined || (typeof rec.a === 'string' && rec.a.trim().length > 0),
          'area parent is absent (major) or a non-empty string',
          `${city.file}: ${rec.n}`,
        );
        cityAreas += 1;
        if (typeof rec.n === 'string') {
          let list = cityAreaByName.get(rec.n);
          if (!list) {
            list = [];
            cityAreaByName.set(rec.n, list);
          }
          list.push(rec);
        }
      }

      if (typeof rec.n === 'string') {
        if (typeof rec.a === 'string' && rec.a.length > 0) {
          parentChecks.push({ n: rec.n, a: rec.a });
        }
        const dk = `${fold(rec.n, ctx.tokens)}|${typeof rec.a === 'string' ? rec.a : ''}`;
        let list = byKeyKind.get(dk);
        if (!list) {
          list = [];
          byKeyKind.set(dk, list);
        }
        list.push({ n: rec.n, lat: g[0], lon: g[1] });
      }
    }

    let dupPairs = 0;
    for (const list of byKeyKind.values()) {
      if (list.length < 2) continue;
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          const d = haversineM(list[i].lat, list[i].lon, list[j].lat, list[j].lon);
          if (d <= FINAL_DUPLICATE_RADIUS_M) {
            dupPairs += 1;
            c.ok(
              false,
              'no two records within 500 m share a folded name and a',
              `${city.id}: ${list[i].n} / ${list[j].n} @ ${d.toFixed(0)} m`,
            );
          }
        }
      }
    }
    if (dupPairs === 0) c.ok(true, 'no two records within 500 m share a folded name and a', city.id);

    // ---- §11 parents: areas only, same city, major locality last
    const areaList = [...cityAreaByName.values()].flat().map((a) => ({ n: a.n, g: a.g }));
    const areaNameSet = new Set(cityAreaByName.keys());
    const majorNameSet = new Set(
      [...cityAreaByName.entries()]
        .filter(([, list]) => list.some((r) => r.a === undefined))
        .map(([name]) => name),
    );
    const hasMajor = majorNameSet.size > 0;
    for (const check of parentChecks) {
      // Area names may contain commas ("Gorakhpur, Jabalpur"), so parse `a`
      // against the city's area names instead of splitting blindly.
      const parts = parseParent(check.a, areaNameSet, majorNameSet);
      if (parts === null) {
        c.ok(
          !hasMajor && check.a === city.name,
          'parent names an area in this city',
          `${city.id}: ${check.n} -> ${check.a}`,
        );
        continue;
      }
      c.ok(true, 'parent names an area in this city', `${city.id}: ${check.n}`);
      c.ok(
        majorNameSet.has(parts[parts.length - 1]),
        'the last parent is a major locality (no a)',
        `${city.id}: ${check.n} -> ${check.a}`,
      );
      // A chowk/phata whose base exists nearby must never be a parent.
      if (placeSuffixRe) {
        for (const part of parts) {
          const m = placeSuffixRe.exec(part);
          if (!m) continue;
          const parentRec = (cityAreaByName.get(part) ?? [])[0];
          if (!parentRec) continue;
          const base = normalizeName(m[1]);
          const nearBase = areaList.some(
            (a) =>
              normalizeName(a.n) === base &&
              haversineM(a.g[0], a.g[1], parentRec.g[0], parentRec.g[1]) <= baseRadiusM,
          );
          if (nearBase) {
            c.ok(false, 'no chowk/phata with a base nearby is a parent', `${city.id}: ${part}`);
          }
        }
      }
    }

    totalAreas += cityAreas;
    totalPlaces += cityPlaces;
    if (verbose) {
      log.info(
        `   ${city.id}: ${formatInt(payload.records.length)} records ` +
          `(${formatInt(cityAreas)} areas, ${formatInt(cityPlaces)} places)`,
      );
    }
  }

  // ------------------------------------------------------------------ layout
  c.setSection('layout');
  const fFiles = walkFiles(path.join(outDir, 'f')).map((f) => `f/${f}`);
  const stray = fFiles.filter((f) => !referencedFiles.has(f));
  c.ok(stray.length === 0, 'no unlisted city files in f/', stray.slice(0, 5).join(', '));
  const distFiles = walkFiles(outDir);
  const forbidden = distFiles.filter((f) =>
    FORBIDDEN_SUFFIXES.some((s) => f.toLowerCase().endsWith(s)),
  );
  c.ok(forbidden.length === 0, 'no raw pbf / database artifacts in dist', forbidden.slice(0, 5).join(', '));

  log.info(
    `checked ${formatInt(index.cities.length)} cities, ${formatInt(totalAreas)} areas, ` +
      `${formatInt(totalPlaces)} places, ${formatInt(index.cities.length)} city file(s)`,
  );

  return finish(c, log);
}
