/**
 * `databox audit` - read-only profile of the OSM extract for one bucket.
 *
 * Answers the questions the v2 design depends on, before any build changes:
 *   - how many named features are in the bucket (nodes + ways)
 *   - how many carry an address (any `addr:*` tag)
 *   - how many have a non-Latin name (no Latin `name:en` / `name`)
 *   - how often the key locality names appear in names vs in addresses
 *   - the most common feature categories
 *
 * Two streaming passes over the .osm.pbf (nodes, then ways), keeping only the
 * coordinates of nodes inside the bucket bbox, so it stays light. Relations
 * are counted but not geo-located (they are a tiny share of features); the
 * count is printed so nothing is dropped silently.
 */

import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, loadConfig } from '../lib/config.js';
import { openPbf, decodeBlob, parsePrimitiveBlock } from '../lib/pbf.js';
import { IdMap } from '../lib/idmap.js';
import { centroidOfPoints, insideBbox } from '../lib/geo.js';
import { collapseSpace, normalizeName } from '../lib/normalize.js';
import { createLogger, formatInt } from '../lib/log.js';
import { boolFlag, strFlag, UsageError } from '../lib/cli.js';

const CATEGORY_KEYS = [
  'place', 'amenity', 'shop', 'leisure', 'tourism', 'historic',
  'office', 'building', 'landuse', 'junction', 'highway', 'railway',
];
const DEFAULT_NAMES = ['Wakad', 'Baner', 'Pashan', 'Sutarwadi'];

/** True when a string carries a letter from a non-Latin script. */
function isNonLatin(s) {
  for (const ch of s) {
    if (/\p{L}/u.test(ch) && !/\p{Script=Latin}/u.test(ch)) return true;
  }
  return false;
}

function tagsOf(strings, ks, vs, n) {
  const tags = {};
  for (let i = 0; i < n; i += 1) tags[strings[ks[i]]] = strings[vs[i]];
  return tags;
}

function hasName(tags) {
  return Boolean(collapseSpace(tags.name || '') || collapseSpace(tags['name:en'] || ''));
}

function hasAddress(tags) {
  for (const [k, v] of Object.entries(tags)) {
    if (k.startsWith('addr:') && String(v).trim()) return true;
  }
  return false;
}

/** A named relation that is a place-like feature (not a route/boundary). */
function isFeatureRelation(tags) {
  if (!hasName(tags)) return false;
  if (hasAddress(tags)) return true;
  return CATEGORY_KEYS.some((k) => Boolean(tags[k]));
}

/** Every name-ish value on a feature (for "appears in names"). */
function nameText(tags) {
  const parts = [];
  for (const [k, v] of Object.entries(tags)) {
    if (!v) continue;
    if (
      k === 'name' || k.startsWith('name:') || k === 'alt_name' ||
      k === 'official_name' || k === 'old_name' || k === 'short_name' || k === 'loc_name'
    ) {
      parts.push(v);
    }
  }
  return parts.join(' ');
}

/** Every `addr:*` value on a feature (for "appears in addresses"). */
function addressText(tags) {
  const parts = [];
  for (const [k, v] of Object.entries(tags)) {
    if (k.startsWith('addr:') && v) parts.push(v);
  }
  return parts.join(' ');
}

/** The display name v2 will use: `name:en` if present, else `name`. */
function displayName(tags) {
  return collapseSpace(tags['name:en'] || '') || collapseSpace(tags.name || '');
}

function containsWords(haystackNorm, needleNorm) {
  if (!needleNorm) return false;
  return ` ${haystackNorm} `.includes(` ${needleNorm} `);
}

function newStats(names) {
  return {
    named: 0,
    withAddress: 0,
    nonLatin: 0,
    relationsInBucket: 0,
    categories: new Map(),
    mentions: Object.fromEntries(names.map((n) => [n, { name: 0, address: 0 }])),
  };
}

function accumulate(stats, tags, names) {
  const named = hasName(tags);
  const addr = hasAddress(tags);
  if (named) {
    stats.named += 1;
    if (addr) stats.withAddress += 1;
    if (isNonLatin(displayName(tags))) stats.nonLatin += 1;
    for (const k of CATEGORY_KEYS) {
      if (tags[k]) {
        stats.categories.set(k, (stats.categories.get(k) ?? 0) + 1);
        break;
      }
    }
  }
  const nameNorm = named ? normalizeName(nameText(tags)) : '';
  const addrNorm = addr ? normalizeName(addressText(tags)) : '';
  for (const n of names) {
    const key = normalizeName(n);
    if (named && containsWords(nameNorm, key)) stats.mentions[n].name += 1;
    if (addr && containsWords(addrNorm, key)) stats.mentions[n].address += 1;
  }
}

/** True when a tagged feature is worth geo-locating (a name or an address). */
function isRelevant(strings, ks, n) {
  for (let i = 0; i < n; i += 1) {
    const k = strings[ks[i]];
    if (k === 'name' || k === 'name:en' || k.startsWith('addr:')) return true;
  }
  return false;
}

function scan(pbfPath, handlers) {
  const pbf = openPbf(pbfPath);
  try {
    for (let h = pbf.nextHeader(); h; h = pbf.nextHeader()) {
      if (h.type !== 'OSMData') {
        pbf.skipData(h.datasize);
        continue;
      }
      parsePrimitiveBlock(decodeBlob(pbf.readData(h.datasize)), handlers);
    }
  } finally {
    pbf.close();
  }
}

/** Pass 1: coordinates of nodes inside the bbox + node feature stats. */
function passNodes(pbfPath, bbox, stats, names) {
  const map = new IdMap(200000);
  scan(pbfPath, {
    onNode(id, lat, lon, strings, ks, vs, n) {
      if (!insideBbox(lat, lon, bbox)) return;
      map.reserve(id);
      map.setIfPresent(id, lat, lon);
      if (n > 0 && isRelevant(strings, ks, n)) {
        accumulate(stats, tagsOf(strings, ks, vs, n), names);
      }
    },
  });
  return map;
}

class Scratch {
  constructor() {
    this.arr = new Float64Array(1024);
  }
  ensure(points) {
    const need = points * 2;
    if (this.arr.length < need) {
      let len = this.arr.length;
      while (len < need) len *= 2;
      this.arr = new Float64Array(len);
    }
    return this.arr;
  }
}

/** Pass 2: way geometry resolved from the bbox node map + candidate relations. */
function passWays(pbfPath, bbox, map, stats, names, relations) {
  const scratch = new Scratch();
  scan(pbfPath, {
    onWay(id, strings, ks, vs, n, refs, nRefs) {
      if (n === 0 || nRefs === 0) return;
      if (!isRelevant(strings, ks, n)) return;
      const pts = scratch.ensure(nRefs);
      let count = 0;
      for (let i = 0; i < nRefs; i += 1) {
        const c = map.get(refs[i]);
        if (!c) continue;
        pts[2 * count] = c.lat;
        pts[2 * count + 1] = c.lon;
        count += 1;
      }
      if (count === 0) return;
      const c = centroidOfPoints(pts, count);
      if (!c || !insideBbox(c.lat, c.lon, bbox)) return;
      accumulate(stats, tagsOf(strings, ks, vs, n), names);
    },
    onRelation(id, strings, ks, vs, n, roles, memids, mtypes, nMembers) {
      if (n === 0) return;
      const tags = tagsOf(strings, ks, vs, n);
      if (!isFeatureRelation(tags)) return;
      const wayIds = [];
      const nodeIds = [];
      for (let i = 0; i < nMembers; i += 1) {
        if (mtypes[i] === 1) wayIds.push(memids[i]);
        else if (mtypes[i] === 0) nodeIds.push(memids[i]);
      }
      relations.push({ id, tags, wayIds, nodeIds });
    },
  });
}

/** Pass 3: centroids for the member ways of the candidate relations. */
function passMemberWays(pbfPath, wanted, map) {
  const centroids = new Map();
  if (wanted.size === 0) return centroids;
  const scratch = new Scratch();
  scan(pbfPath, {
    onWay(id, strings, ks, vs, n, refs, nRefs) {
      if (nRefs === 0 || !wanted.has(id)) return;
      const pts = scratch.ensure(nRefs);
      let count = 0;
      for (let i = 0; i < nRefs; i += 1) {
        const c = map.get(refs[i]);
        if (!c) continue;
        pts[2 * count] = c.lat;
        pts[2 * count + 1] = c.lon;
        count += 1;
      }
      if (count === 0) return;
      const c = centroidOfPoints(pts, count);
      if (c) centroids.set(id, { lat: c.lat, lon: c.lon });
    },
  });
  return centroids;
}

/** Mean of a relation's member geometries; counted only when inside the bbox. */
function resolveRelations(relations, wayCentroids, map, bbox, stats, names) {
  for (const rel of relations) {
    let latSum = 0;
    let lonSum = 0;
    let count = 0;
    for (const wid of rel.wayIds) {
      const c = wayCentroids.get(wid);
      if (c) {
        latSum += c.lat;
        lonSum += c.lon;
        count += 1;
      }
    }
    for (const nid of rel.nodeIds) {
      const c = map.get(nid);
      if (c) {
        latSum += c.lat;
        lonSum += c.lon;
        count += 1;
      }
    }
    if (count === 0) continue;
    const lat = latSum / count;
    const lon = lonSum / count;
    if (!insideBbox(lat, lon, bbox)) continue;
    stats.relationsInBucket += 1;
    accumulate(stats, rel.tags, names);
  }
}

const pct = (part, whole) => (whole > 0 ? `${((100 * part) / whole).toFixed(1)}%` : '0.0%');

export async function runAudit(flags) {
  const log = createLogger({ quiet: boolFlag(flags, 'quiet', false), prefix: 'audit' });
  const pbfPath = path.resolve(
    strFlag(flags, 'pbf', path.join(REPO_ROOT, 'data', 'india-latest.osm.pbf')),
  );
  const cityId = strFlag(flags, 'city', 'pune');
  const config = loadConfig();
  const bucket = config.byId.get(cityId);
  if (!bucket) {
    throw new UsageError(`Unknown --city "${cityId}". Known buckets: ${[...config.byId.keys()].join(', ')}`);
  }
  if (!fs.existsSync(pbfPath)) {
    throw new UsageError(
      `Source PBF not found: ${pbfPath}\n` +
        '  Download it from https://download.geofabrik.de/asia/india-latest.osm.pbf\n' +
        '  and place it in ./data/ (git-ignored), or pass --pbf <path>.',
    );
  }
  const namesArg = strFlag(flags, 'names', null);
  const names = namesArg
    ? namesArg.split(',').map((s) => s.trim()).filter(Boolean)
    : DEFAULT_NAMES;

  const bbox = bucket.bbox;
  log.step(`audit ${cityId} [${bbox.join(',')}] from ${path.basename(pbfPath)}`);

  const stats = newStats(names);
  const map = passNodes(pbfPath, bbox, stats, names);
  log.info(`  nodes in bbox: ${formatInt(map.size)}`);
  const relations = [];
  passWays(pbfPath, bbox, map, stats, names, relations);
  const wantedWays = new Set();
  for (const rel of relations) for (const wid of rel.wayIds) wantedWays.add(wid);
  const wayCentroids = passMemberWays(pbfPath, wantedWays, map);
  resolveRelations(relations, wayCentroids, map, bbox, stats, names);
  log.info(`  feature relations: ${formatInt(relations.length)} in file, ${formatInt(stats.relationsInBucket)} in bucket`);

  console.log(`\n== ${cityId} (${bucket.displayName ?? bucket.n})  bbox [${bbox.join(', ')}]`);
  console.log(`  named features (nodes + ways + relations) ${formatInt(stats.named)}`);
  console.log(`  with an address (addr:*)        ${formatInt(stats.withAddress)}  (${pct(stats.withAddress, stats.named)})`);
  console.log(`  non-Latin display name          ${formatInt(stats.nonLatin)}  (${pct(stats.nonLatin, stats.named)})`);
  console.log(`  named feature relations in bucket ${formatInt(stats.relationsInBucket)}`);

  console.log('\n  key names            in names   in addresses');
  for (const n of names) {
    const m = stats.mentions[n];
    console.log(`    ${n.padEnd(16)} ${String(m.name).padStart(9)} ${String(m.address).padStart(14)}`);
  }

  const top = [...stats.categories.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  console.log('\n  top categories');
  for (const [k, count] of top) {
    console.log(`    ${k.padEnd(12)} ${String(count).padStart(9)}`);
  }
  console.log('');

  return { cityId, bbox, stats: { ...stats, categories: Object.fromEntries(stats.categories) } };
}
