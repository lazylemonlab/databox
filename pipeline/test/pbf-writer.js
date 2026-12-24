/**
 * Tiny OSM PBF writer used by the test suite so the pipeline can be exercised
 * end-to-end without downloading a real extract.
 *
 * Supports: dense nodes (with tags), plain nodes, ways, relations.
 */

import fs from 'node:fs';
import zlib from 'node:zlib';

function varint(v) {
  const out = [];
  let x = v;
  while (x >= 0x80) {
    out.push((x % 128) | 0x80);
    x = Math.floor(x / 128);
  }
  out.push(x);
  return Buffer.from(out);
}

function zigzag(v) {
  return v >= 0 ? v * 2 : -v * 2 - 1;
}

function tag(field, wire) {
  return varint(field * 8 + wire);
}

function ld(field, buf) {
  return Buffer.concat([tag(field, 2), varint(buf.length), buf]);
}

function vi(field, value) {
  return Buffer.concat([tag(field, 0), varint(value)]);
}

function packed(field, values, { signed = false } = {}) {
  const parts = values.map((v) => varint(signed ? zigzag(v) : v));
  return ld(field, Buffer.concat(parts));
}

function stringTable(strings) {
  return Buffer.concat(strings.map((s) => ld(1, Buffer.from(s, 'utf8'))));
}

function coordField(lat, lon) {
  // granularity 100 -> 1e-7 degrees per unit
  return { lat: Math.round(lat * 1e7), lon: Math.round(lon * 1e7) };
}

function denseNodesGroup(nodes, intern) {
  const ids = [];
  const lats = [];
  const lons = [];
  const kvs = [];
  let prevId = 0;
  let prevLat = 0;
  let prevLon = 0;
  for (const n of nodes) {
    ids.push(n.id - prevId);
    prevId = n.id;
    const c = coordField(n.lat, n.lon);
    lats.push(c.lat - prevLat);
    prevLat = c.lat;
    lons.push(c.lon - prevLon);
    prevLon = c.lon;
    for (const [k, v] of Object.entries(n.tags ?? {})) {
      kvs.push(intern(k), intern(String(v)));
    }
    kvs.push(0);
  }
  const msg = Buffer.concat([
    packed(1, ids, { signed: true }),
    packed(8, lats, { signed: true }),
    packed(9, lons, { signed: true }),
    packed(10, kvs),
  ]);
  return ld(2, msg);
}

function plainNodesGroup(nodes, intern) {
  const parts = [];
  for (const n of nodes) {
    const c = coordField(n.lat, n.lon);
    const keys = [];
    const vals = [];
    for (const [k, v] of Object.entries(n.tags ?? {})) {
      keys.push(intern(k));
      vals.push(intern(String(v)));
    }
    parts.push(
      ld(
        1,
        Buffer.concat([
          vi(1, zigzag(n.id)),
          packed(2, keys),
          packed(3, vals),
          vi(8, zigzag(c.lat)),
          vi(9, zigzag(c.lon)),
        ]),
      ),
    );
  }
  return Buffer.concat(parts);
}

function waysGroup(ways, intern) {
  const parts = [];
  for (const w of ways) {
    const keys = [];
    const vals = [];
    for (const [k, v] of Object.entries(w.tags ?? {})) {
      keys.push(intern(k));
      vals.push(intern(String(v)));
    }
    const deltas = [];
    let prev = 0;
    for (const ref of w.refs ?? []) {
      deltas.push(ref - prev);
      prev = ref;
    }
    parts.push(
      ld(
        3,
        Buffer.concat([
          vi(1, w.id),
          packed(2, keys),
          packed(3, vals),
          packed(8, deltas, { signed: true }),
        ]),
      ),
    );
  }
  return Buffer.concat(parts);
}

const MEMBER_TYPES = { node: 0, way: 1, relation: 2 };

function relationsGroup(relations, intern) {
  const parts = [];
  for (const r of relations) {
    const keys = [];
    const vals = [];
    for (const [k, v] of Object.entries(r.tags ?? {})) {
      keys.push(intern(k));
      vals.push(intern(String(v)));
    }
    const roles = [];
    const memids = [];
    const types = [];
    let prev = 0;
    for (const m of r.members ?? []) {
      roles.push(intern(m.role ?? ''));
      memids.push(m.ref - prev);
      prev = m.ref;
      types.push(MEMBER_TYPES[m.type ?? 'way']);
    }
    parts.push(
      ld(
        4,
        Buffer.concat([
          vi(1, r.id),
          packed(2, keys),
          packed(3, vals),
          packed(8, roles),
          packed(9, memids, { signed: true }),
          packed(10, types),
        ]),
      ),
    );
  }
  return Buffer.concat(parts);
}

function writeRecord(fd, type, blockBuf, { raw = false } = {}) {
  const blob = raw
    ? Buffer.concat([vi(2, blockBuf.length), ld(1, blockBuf)])
    : Buffer.concat([vi(2, blockBuf.length), ld(3, zlib.deflateSync(blockBuf))]);
  const header = Buffer.concat([ld(1, Buffer.from(type, 'utf8')), vi(3, blob.length)]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeInt32BE(header.length, 0);
  fs.writeSync(fd, Buffer.concat([lenBuf, header, blob]));
}

/**
 * @param {string} file
 * @param {{nodes?:Array, plainNodes?:Array, ways?:Array, relations?:Array}} data
 *   node { id, lat, lon, tags }
 *   way  { id, refs: number[], tags }
 *   rel  { id, members: [{type:'node'|'way'|'relation', ref, role}], tags }
 */
export function writePbf(file, { nodes = [], plainNodes = [], ways = [], relations = [] } = {}) {
  const strings = [''];
  const index = new Map([['', 0]]);
  const intern = (s) => {
    let i = index.get(s);
    if (i === undefined) {
      i = strings.length;
      strings.push(s);
      index.set(s, i);
    }
    return i;
  };
  const internTags = (f) => {
    for (const [k, v] of Object.entries(f.tags ?? {})) {
      intern(k);
      intern(String(v));
    }
  };
  for (const n of [...nodes, ...plainNodes]) internTags(n);
  for (const w of ways) internTags(w);
  for (const r of relations) {
    internTags(r);
    for (const m of r.members ?? []) intern(m.role ?? '');
  }

  const st = stringTable(strings);
  // PrimitiveBlock = stringtable(1) + repeated PrimitiveGroup(2) + granularity
  const block = (groups) =>
    Buffer.concat([ld(1, st), ...groups.map((g) => ld(2, g)), vi(17, 100), vi(18, 0), vi(19, 0)]);

  const fd = fs.openSync(file, 'w');
  try {
    writeRecord(fd, 'OSMHeader', Buffer.alloc(0), { raw: true });
    if (nodes.length > 0) writeRecord(fd, 'OSMData', block([denseNodesGroup(nodes, intern)]));
    if (plainNodes.length > 0) {
      writeRecord(fd, 'OSMData', block([plainNodesGroup(plainNodes, intern)]));
    }
    if (ways.length > 0) writeRecord(fd, 'OSMData', block([waysGroup(ways, intern)]));
    if (relations.length > 0) {
      writeRecord(fd, 'OSMData', block([relationsGroup(relations, intern)]));
    }
  } finally {
    fs.closeSync(fd);
  }
  return file;
}
