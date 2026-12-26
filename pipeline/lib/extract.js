/**
 * Streaming extraction of locality features from an .osm.pbf.
 *
 * Three passes over the same file, each inflating only what it needs:
 *   A. relations  -> candidate multipolygons / place relations + member lists
 *   B. ways       -> candidate polygons (and the untagged member ways of A)
 *   C. nodes      -> coordinates for referenced node ids + place/landuse nodes
 *
 * Nothing is held in memory except candidate records and a compact id->coord
 * table, so the all-India extract fits in a couple of GB of RAM.
 */

import { openPbf, decodeBlob, parsePrimitiveBlock } from './pbf.js';
import { IdMap, F64Pool } from './idmap.js';
import { centroidOfPoints, insideBbox } from './geo.js';
import { collapseSpace } from './normalize.js';

const REL_AREA_TYPES = new Set(['multipolygon', 'boundary']);

/**
 * Compile config/extract.json rules into what the extractor needs:
 *   - `rules`: first-match-wins list with compiled regexes
 *   - `wantedKeys`: the OSM tag keys readTags must keep (derived from the rules)
 */
export function compileRules(rules) {
  const compiled = [];
  const wanted = new Set(['name', 'name:en', 'type', 'addr:street', 'addr:suburb', 'addr:neighbourhood']);
  for (const r of rules ?? []) {
    if (r.enabled === false) continue;
    const when = Object.entries(r.when).map(([key, values]) => {
      wanted.add(key);
      return [key, new Set(values)];
    });
    const require = r.require ?? null;
    for (const key of require ?? []) wanted.add(key);
    compiled.push({
      id: r.id,
      k: r.k,
      when,
      require,
      nameRe: r.nameMatches ? new RegExp(r.nameMatches, 'i') : null,
      t: r.t ?? null,
    });
  }
  return { rules: compiled, wantedKeys: [...wanted] };
}

/**
 * Returns a tag reader that keeps only the wanted keys. The sid -> slot cache
 * is memoised per string table, which is the hot path over ~50M features.
 * Slot 0 = uncached, 1 = not wanted, n+2 = wantedKeys[n].
 */
function makeTagReader(wantedKeys) {
  const index = new Map(wantedKeys.map((k, i) => [k, i + 2]));
  let lastStrings = null;
  let cache = null;
  return function readTags(strings, ks, vs, n) {
    if (n === 0) return null;
    if (strings !== lastStrings) {
      lastStrings = strings;
      cache = new Int16Array(strings.length + 1);
    }
    let out = null;
    for (let i = 0; i < n; i += 1) {
      const sid = ks[i];
      let slot = cache[sid];
      if (slot === 0) {
        slot = index.get(strings[sid]) ?? 1;
        cache[sid] = slot;
      }
      if (slot === 1) continue;
      if (out === null) out = { tagCount: n };
      out[wantedKeys[slot - 2]] = strings[vs[i]];
    }
    return out;
  };
}

/**
 * The single place where "is this a feature, and is it an area or a place?" is
 * decided. Driven entirely by the compiled rules from config/extract.json:
 * rules are tried in order and the first match wins.
 */
export function classify(tags, rules) {
  const name = collapseSpace(tags.name || tags['name:en'] || '');
  if (!name) return null;
  for (const rule of rules) {
    let matchedKey = null;
    let matchedValue = null;
    let ok = true;
    for (const [key, values] of rule.when) {
      const value = tags[key];
      if (typeof value !== 'string' || !values.has(value)) {
        ok = false;
        break;
      }
      if (matchedKey === null) {
        matchedKey = key;
        matchedValue = value;
      }
    }
    if (!ok) continue;
    if (rule.require && !rule.require.some((key) => typeof tags[key] === 'string' && tags[key] !== '')) {
      continue;
    }
    if (rule.nameRe && !rule.nameRe.test(name)) continue;
    return { k: rule.k, name, type: rule.t ?? `${matchedKey}=${matchedValue}` };
  }
  return null;
}

/** Higher = better survivor when two records collide inside the dedupe radius. */
function richness(tags, polygon) {
  let r = polygon ? 4 : 0;
  if (tags['addr:suburb']) r += 2;
  if (tags['addr:neighbourhood']) r += 2;
  if (tags['addr:street']) r += 1;
  if (tags.name && tags['name:en']) r += 1;
  r += Math.min(tags.tagCount ?? 0, 8) * 0.25;
  return r;
}

function newStats() {
  return {
    relationsScanned: 0,
    waysScanned: 0,
    nodesScanned: 0,
    candidateRelations: 0,
    candidateWays: 0,
    candidateNodes: 0,
    memberWaysStored: 0,
    nodeRefsNeeded: 0,
    featuresRaw: 0,
    droppedNoGeometry: 0,
    droppedOutsideIndia: 0,
  };
}

function scan(pbfPath, handlers) {
  const pbf = openPbf(pbfPath);
  try {
    for (let h = pbf.nextHeader(); h; h = pbf.nextHeader()) {
      if (h.type !== 'OSMData') {
        pbf.skipData(h.datasize);
        continue;
      }
      const data = decodeBlob(pbf.readData(h.datasize));
      parsePrimitiveBlock(data, handlers);
    }
  } finally {
    pbf.close();
  }
}

/** Pass A: candidate relations plus every multipolygon/boundary relation. */
function passRelations(pbfPath, stats, readTags, rules) {
  const rels = new Map();
  scan(pbfPath, {
    onRelation(id, strings, ks, vs, n, roles, memids, mtypes, nMembers) {
      stats.relationsScanned += 1;
      const tags = readTags(strings, ks, vs, n);
      const cls = tags ? classify(tags, rules) : null;
      const isAreaType = tags?.type ? REL_AREA_TYPES.has(tags.type) : false;
      if (!cls && !isAreaType) return;
      const memTypes = new Uint8Array(nMembers);
      const memIds = new Float64Array(nMembers);
      for (let i = 0; i < nMembers; i += 1) {
        memTypes[i] = mtypes[i];
        memIds[i] = memids[i];
      }
      rels.set(id, { id, cls, tags, memTypes, memIds });
      if (cls) stats.candidateRelations += 1;
    },
  });
  return rels;
}

/** Walk candidate relations transitively to find the ways/nodes we must keep. */
function collectMembers(rels, candidateIds) {
  const neededWays = new Set();
  const neededNodes = new Set();
  const seen = new Set();
  const stack = [...candidateIds];
  while (stack.length > 0) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const rel = rels.get(id);
    if (!rel) continue;
    for (let i = 0; i < rel.memIds.length; i += 1) {
      const t = rel.memTypes[i];
      const mid = rel.memIds[i];
      if (t === 0) neededNodes.add(mid);
      else if (t === 1) neededWays.add(mid);
      else if (t === 2) stack.push(mid);
    }
  }
  return { neededWays, neededNodes };
}

/** Pass B: candidate ways + geometry for untagged member ways of relations. */
function passWays(pbfPath, neededWays, stats, readTags, rules) {
  const candidates = [];
  const memberGeom = new Map();
  const refPool = new F64Pool(1 << 20);

  scan(pbfPath, {
    onWay(id, strings, ks, vs, n, refs, nRefs) {
      stats.waysScanned += 1;
      if (nRefs === 0) return;
      const needed = neededWays.has(id);
      let tags = null;
      let cls = null;
      if (n > 0) {
        tags = readTags(strings, ks, vs, n);
        if (tags) cls = classify(tags, rules);
      }
      if (!cls && !needed) return;
      const start = refPool.length;
      for (let i = 0; i < nRefs; i += 1) refPool.push(refs[i]);
      const geom = { start, len: nRefs };
      memberGeom.set(id, geom);
      if (cls) {
        stats.candidateWays += 1;
        candidates.push({
          osmType: 'way',
          osmId: id,
          k: cls.k,
          name: cls.name,
          type: cls.type,
          rich: richness(tags, nRefs >= 4),
          addrSuburb: tags['addr:suburb'],
          addrNeigh: tags['addr:neighbourhood'],
          start,
          len: nRefs,
        });
      } else {
        stats.memberWaysStored += 1;
      }
    },
  });

  return { candidates, memberGeom, refPool };
}

/** Pass C: node coordinates (only reserved ids) + tagged node features. */
function passNodes(pbfPath, { refPool, neededNodes }, stats, readTags, rules) {
  const ids = refPool.copySortedUnique();
  const map = new IdMap(ids.length + neededNodes.size);
  for (let i = 0; i < ids.length; i += 1) map.reserve(ids[i]);
  for (const id of neededNodes) map.reserve(id);
  stats.nodeRefsNeeded = map.size;

  const nodeFeatures = [];
  scan(pbfPath, {
    onNode(id, lat, lon, strings, ks, vs, n) {
      stats.nodesScanned += 1;
      if (n > 0) {
        const tags = readTags(strings, ks, vs, n);
        if (tags) {
          const cls = classify(tags, rules);
          if (cls) {
            stats.candidateNodes += 1;
            nodeFeatures.push({
              osmType: 'node',
              osmId: id,
              k: cls.k,
              name: cls.name,
              type: cls.type,
              rich: richness(tags, false),
              addrSuburb: tags['addr:suburb'],
              addrNeigh: tags['addr:neighbourhood'],
              lat,
              lon,
              polygon: false,
            });
          }
        }
      }
      map.setIfPresent(id, lat, lon);
    },
  });

  return { map, nodeFeatures };
}

class Scratch {
  constructor() {
    this.arr = new Float64Array(512);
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

function gatherWayPoints(start, len, refPool, map, scratch) {
  const pts = scratch.ensure(len);
  const arr = refPool.arr;
  let n = 0;
  for (let i = 0; i < len; i += 1) {
    const c = map.get(arr[start + i]);
    if (!c) continue;
    pts[2 * n] = c.lat;
    pts[2 * n + 1] = c.lon;
    n += 1;
  }
  return n;
}

/** Area-weighted centroid over every member ring of a (nested) relation. */
function resolveRelation(rel, rels, memberGeom, refPool, map, scratch) {
  const visited = new Set([rel.id]);
  const queue = [rel];
  let wSum = 0;
  let latSum = 0;
  let lonSum = 0;
  let ptLat = 0;
  let ptLon = 0;
  let ptCount = 0;

  while (queue.length > 0) {
    const cur = queue.shift();
    for (let i = 0; i < cur.memIds.length; i += 1) {
      const t = cur.memTypes[i];
      const mid = cur.memIds[i];
      if (t === 1) {
        const geom = memberGeom.get(mid);
        if (!geom) continue;
        const n = gatherWayPoints(geom.start, geom.len, refPool, map, scratch);
        if (n === 0) continue;
        const pts = scratch.arr;
        const c = centroidOfPoints(pts, n);
        if (!c) continue;
        const w = Math.abs(c.area2);
        if (w > 0) {
          wSum += w;
          latSum += c.lat * w;
          lonSum += c.lon * w;
        }
        for (let j = 0; j < n; j += 1) {
          ptLat += pts[2 * j];
          ptLon += pts[2 * j + 1];
        }
        ptCount += n;
      } else if (t === 0) {
        const c = map.get(mid);
        if (!c) continue;
        ptLat += c.lat;
        ptLon += c.lon;
        ptCount += 1;
      } else if (t === 2 && !visited.has(mid)) {
        visited.add(mid);
        const nested = rels.get(mid);
        if (nested) queue.push(nested);
      }
    }
  }

  if (wSum > 0) return { lat: latSum / wSum, lon: lonSum / wSum, polygon: true };
  if (ptCount > 0) return { lat: ptLat / ptCount, lon: ptLon / ptCount, polygon: true };
  return null;
}

function pushIfInIndia(features, feature, indiaBbox, stats) {
  if (!insideBbox(feature.lat, feature.lon, indiaBbox)) {
    stats.droppedOutsideIndia += 1;
    return;
  }
  features.push(feature);
}

/**
 * Run the three passes and return every candidate feature with coordinates.
 *
 * @param {{pbfPath:string, indiaBbox?:number[], rules:Array<object>, log?:object}} opts
 * @returns {{features:Array<object>, stats:object}}
 */
export function extractFeatures({ pbfPath, indiaBbox = [6, 68, 38, 98], rules, log = null }) {
  const stats = newStats();
  const compiled = compileRules(rules);
  const readTags = makeTagReader(compiled.wantedKeys);
  log?.info(
    `extract rules: ${compiled.rules.length} active, keeping tag keys: ${compiled.wantedKeys.join(', ')}`,
  );

  const rels = passRelations(pbfPath, stats, readTags, compiled.rules);
  log?.info(
    `pass A (relations): scanned ${stats.relationsScanned}, candidates ${stats.candidateRelations}, kept ${rels.size}`,
  );

  const candidateRelIds = [];
  for (const rel of rels.values()) if (rel.cls) candidateRelIds.push(rel.id);
  const { neededWays, neededNodes } = collectMembers(rels, candidateRelIds);
  log?.info(`relation members needed: ${neededWays.size} ways, ${neededNodes.size} nodes`);

  const { candidates: wayCandidates, memberGeom, refPool } = passWays(
    pbfPath,
    neededWays,
    stats,
    readTags,
    compiled.rules,
  );
  log?.info(
    `pass B (ways): scanned ${stats.waysScanned}, candidates ${stats.candidateWays}, member-only ways ${stats.memberWaysStored}`,
  );

  const { map, nodeFeatures } = passNodes(
    pbfPath,
    { refPool, neededNodes },
    stats,
    readTags,
    compiled.rules,
  );
  log?.info(
    `pass C (nodes): scanned ${stats.nodesScanned}, coords kept ${map.size}, node features ${nodeFeatures.length}`,
  );

  const features = [];
  const scratch = new Scratch();

  for (const f of nodeFeatures) pushIfInIndia(features, f, indiaBbox, stats);

  for (const cand of wayCandidates) {
    const n = gatherWayPoints(cand.start, cand.len, refPool, map, scratch);
    if (n === 0) {
      stats.droppedNoGeometry += 1;
      continue;
    }
    const pts = scratch.arr;
    const c = centroidOfPoints(pts, n);
    if (!c) {
      stats.droppedNoGeometry += 1;
      continue;
    }
    const closed =
      n >= 4 &&
      Math.abs(pts[0] - pts[2 * (n - 1)]) < 1e-9 &&
      Math.abs(pts[1] - pts[2 * (n - 1) + 1]) < 1e-9;
    pushIfInIndia(
      features,
      {
        osmType: 'way',
        osmId: cand.osmId,
        k: cand.k,
        name: cand.name,
        type: cand.type,
        rich: cand.rich,
        addrSuburb: cand.addrSuburb,
        addrNeigh: cand.addrNeigh,
        lat: c.lat,
        lon: c.lon,
        polygon: closed,
      },
      indiaBbox,
      stats,
    );
  }

  for (const rel of rels.values()) {
    if (!rel.cls) continue;
    const c = resolveRelation(rel, rels, memberGeom, refPool, map, scratch);
    if (!c) {
      stats.droppedNoGeometry += 1;
      continue;
    }
    pushIfInIndia(
      features,
      {
        osmType: 'relation',
        osmId: rel.id,
        k: rel.cls.k,
        name: rel.cls.name,
        type: rel.cls.type,
        rich: richness(rel.tags, true),
        addrSuburb: rel.tags['addr:suburb'],
        addrNeigh: rel.tags['addr:neighbourhood'],
        lat: c.lat,
        lon: c.lon,
        polygon: c.polygon,
      },
      indiaBbox,
      stats,
    );
  }

  stats.featuresRaw = features.length;
  return { features, stats };
}


