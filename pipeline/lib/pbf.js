/**
 * Minimal, dependency-free OpenStreetMap PBF reader.
 *
 * Why hand-rolled: the pipeline must run on a stock GitHub runner and on a
 * laptop with zero npm dependencies, and it must be able to walk a 1.4 GB
 * `india-latest.osm.pbf` in three cheap passes (relations -> ways -> nodes)
 * without inflating the blocks it does not need.
 *
 * Format reference: https://wiki.openstreetmap.org/wiki/PBF_Format
 *
 * A file is a flat sequence of records:
 *   4-byte big-endian length | BlobHeader (type, datasize) | Blob (zlib/raw)
 * Blob types: OSMHeader | OSMData. We only decode OSMData.
 */

import fs from 'node:fs';
import zlib from 'node:zlib';

const POW2 = new Float64Array(64);
for (let i = 0; i < 64; i += 1) POW2[i] = 2 ** i;

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }

  get eof() {
    return this.pos >= this.buf.length;
  }

  varint() {
    const buf = this.buf;
    let pos = this.pos;
    let b = buf[pos];
    if (b === undefined) throw new Error('pbf: unexpected end of buffer (varint)');
    if (b < 0x80) {
      this.pos = pos + 1;
      return b;
    }
    let result = b & 0x7f;
    let shift = 7;
    for (;;) {
      b = buf[++pos];
      if (b === undefined) throw new Error('pbf: unexpected end of buffer (varint)');
      result += (b & 0x7f) * POW2[shift];
      if (b < 0x80) break;
      shift += 7;
      if (shift > 63) throw new Error('pbf: varint overflow');
    }
    this.pos = pos + 1;
    return result;
  }

  svarint() {
    const v = this.varint();
    return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
  }

  bytes() {
    const len = this.varint();
    const start = this.pos;
    const end = start + len;
    if (end > this.buf.length) throw new Error('pbf: truncated length-delimited field');
    this.pos = end;
    return this.buf.subarray(start, end);
  }

  string() {
    return this.bytes().toString('utf8');
  }

  skip(wire) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) {
      const len = this.varint();
      this.pos += len;
    } else if (wire === 5) this.pos += 4;
    else throw new Error(`pbf: unsupported wire type ${wire}`);
  }
}

/**
 * Repeated scalar fields may be packed (wire 2) or repeated one-by-one
 * (wire 0). Protobuf encoders always pack, but we tolerate both.
 */
function packedField(r, wire) {
  if (wire === 2) return r.bytes();
  if (wire === 0) {
    const v = r.varint();
    const single = Buffer.allocUnsafe(10);
    let i = 0;
    let x = v;
    while (x >= 0x80) {
      single[i++] = (x % 128) | 0x80;
      x = Math.floor(x / 128);
    }
    single[i++] = x;
    return single.subarray(0, i);
  }
  throw new Error(`pbf: unsupported wire type ${wire} for packed field`);
}

/** Reusable scratch buffers. Handlers must consume them synchronously. */
const S = {
  keySids: new Int32Array(1024),
  valSids: new Int32Array(1024),
  roles: new Int32Array(1024),
  memids: new Float64Array(1024),
  mtypes: new Uint8Array(1024),
  refs: new Float64Array(4096),
};

function grow(name) {
  const cur = S[name];
  const next =
    cur instanceof Float64Array
      ? new Float64Array(cur.length * 2)
      : cur instanceof Uint8Array
        ? new Uint8Array(cur.length * 2)
        : new Int32Array(cur.length * 2);
  next.set(cur);
  S[name] = next;
  return next;
}

/** Decode a packed varint array into S[name]; returns the element count. */
function decodePacked(src, name, zigzag) {
  if (!src || src.length === 0) return 0;
  const r = new Reader(src);
  let arr = S[name];
  let n = 0;
  while (!r.eof) {
    if (n === arr.length) arr = grow(name);
    arr[n++] = zigzag ? r.svarint() : r.varint();
  }
  return n;
}

/**
 * Parse one PrimitiveBlock and drive the handlers.
 *
 * handlers = {
 *   onNode(id, lat, lon, strings, keySids, valSids, nTags)
 *   onWay(id, strings, keySids, valSids, nTags, refs, nRefs)      // refs = absolute node ids
 *   onRelation(id, strings, keySids, valSids, nTags, roles, memids, mtypes, nMembers)
 * }
 * Any handler may be omitted. `mtypes`: 0=node, 1=way, 2=relation.
 * Scratch arrays passed to a handler are reused for the next feature, so
 * handlers must copy anything they keep.
 */
export function parsePrimitiveBlock(data, handlers) {
  const r = new Reader(data);
  const strings = [];
  const groups = [];
  let granularity = 100;
  let latOffset = 0;
  let lonOffset = 0;

  while (!r.eof) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) {
      const sr = new Reader(r.bytes());
      while (!sr.eof) {
        const t = sr.varint();
        const f = t >>> 3;
        const w = t & 7;
        if (f === 1 && w === 2) strings.push(sr.bytes().toString('utf8'));
        else sr.skip(w);
      }
    } else if (field === 2 && wire === 2) {
      groups.push(r.bytes());
    } else if (field === 17 && wire === 0) granularity = r.varint();
    else if (field === 18 && wire === 0) latOffset = r.varint();
    else if (field === 19 && wire === 0) lonOffset = r.varint();
    else r.skip(wire);
  }

  const ctx = { strings, granularity, latOffset, lonOffset, handlers };
  for (let i = 0; i < groups.length; i += 1) parseGroup(groups[i], ctx);
}

function parseGroup(buf, ctx) {
  const r = new Reader(buf);
  while (!r.eof) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire !== 2) {
      r.skip(wire);
      continue;
    }
    const sub = r.bytes();
    if (field === 1) {
      if (ctx.handlers.onNode) parseNode(sub, ctx);
    } else if (field === 2) {
      if (ctx.handlers.onNode) parseDenseNodes(sub, ctx);
    } else if (field === 3) {
      if (ctx.handlers.onWay) parseWay(sub, ctx);
    } else if (field === 4) {
      if (ctx.handlers.onRelation) parseRelation(sub, ctx);
    }
  }
}

function parseNode(buf, ctx) {
  const r = new Reader(buf);
  let id = 0;
  let lat = 0;
  let lon = 0;
  let keys = null;
  let vals = null;
  while (!r.eof) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) id = r.svarint();
    else if (field === 2) keys = packedField(r, wire);
    else if (field === 3) vals = packedField(r, wire);
    else if (field === 8 && wire === 0) lat = r.svarint();
    else if (field === 9 && wire === 0) lon = r.svarint();
    else r.skip(wire);
  }
  const n = decodePacked(keys, 'keySids', false);
  decodePacked(vals, 'valSids', false);
  const { handlers, granularity, latOffset, lonOffset } = ctx;
  handlers.onNode?.(
    id,
    1e-9 * (latOffset + granularity * lat),
    1e-9 * (lonOffset + granularity * lon),
    ctx.strings,
    S.keySids,
    S.valSids,
    n,
  );
}

function parseDenseNodes(buf, ctx) {
  const r = new Reader(buf);
  let ids = null;
  let lats = null;
  let lons = null;
  let kvs = null;
  while (!r.eof) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1) ids = packedField(r, wire);
    else if (field === 8) lats = packedField(r, wire);
    else if (field === 9) lons = packedField(r, wire);
    else if (field === 10) kvs = packedField(r, wire);
    else r.skip(wire);
  }
  if (!ids || !lats || !lons) return;

  const idR = new Reader(ids);
  const latR = new Reader(lats);
  const lonR = new Reader(lons);
  const kvR = kvs && kvs.length ? new Reader(kvs) : null;
  const { handlers, granularity, latOffset, lonOffset, strings } = ctx;
  let id = 0;
  let lat = 0;
  let lon = 0;

  while (!idR.eof) {
    id += idR.svarint();
    lat += latR.svarint();
    lon += lonR.svarint();
    let n = 0;
    if (kvR) {
      while (!kvR.eof) {
        const k = kvR.varint();
        if (k === 0) break;
        const v = kvR.varint();
        if (n === S.keySids.length) {
          grow('keySids');
          grow('valSids');
        }
        S.keySids[n] = k;
        S.valSids[n] = v;
        n += 1;
      }
    }
    handlers.onNode?.(
      id,
      1e-9 * (latOffset + granularity * lat),
      1e-9 * (lonOffset + granularity * lon),
      strings,
      S.keySids,
      S.valSids,
      n,
    );
  }
}

function parseWay(buf, ctx) {
  const r = new Reader(buf);
  let id = 0;
  let keys = null;
  let vals = null;
  let refs = null;
  while (!r.eof) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) id = r.varint();
    else if (field === 2) keys = packedField(r, wire);
    else if (field === 3) vals = packedField(r, wire);
    else if (field === 8) refs = packedField(r, wire);
    else r.skip(wire);
  }
  const n = decodePacked(keys, 'keySids', false);
  decodePacked(vals, 'valSids', false);
  const nRefs = decodePacked(refs, 'refs', true);
  const ra = S.refs;
  let acc = 0;
  for (let i = 0; i < nRefs; i += 1) {
    acc += ra[i];
    ra[i] = acc;
  }
  ctx.handlers.onWay?.(id, ctx.strings, S.keySids, S.valSids, n, ra, nRefs);
}

function parseRelation(buf, ctx) {
  const r = new Reader(buf);
  let id = 0;
  let keys = null;
  let vals = null;
  let roles = null;
  let memids = null;
  let types = null;
  while (!r.eof) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) id = r.varint();
    else if (field === 2) keys = packedField(r, wire);
    else if (field === 3) vals = packedField(r, wire);
    else if (field === 8) roles = packedField(r, wire);
    else if (field === 9) memids = packedField(r, wire);
    else if (field === 10) types = packedField(r, wire);
    else r.skip(wire);
  }
  const n = decodePacked(keys, 'keySids', false);
  decodePacked(vals, 'valSids', false);
  decodePacked(roles, 'roles', false);
  const nM = decodePacked(memids, 'memids', true);
  decodePacked(types, 'mtypes', false);
  const ma = S.memids;
  let acc = 0;
  for (let i = 0; i < nM; i += 1) {
    acc += ma[i];
    ma[i] = acc;
  }
  ctx.handlers.onRelation?.(
    id,
    ctx.strings,
    S.keySids,
    S.valSids,
    n,
    S.roles,
    ma,
    S.mtypes,
    nM,
  );
}

/**
 * Open a .osm.pbf and iterate its blobs without buffering the whole file.
 *
 *   const pbf = openPbf(path);
 *   for (let h = pbf.nextHeader(); h; h = pbf.nextHeader()) {
 *     if (h.type !== 'OSMData') { pbf.skipData(h.datasize); continue; }
 *     const raw = decodeBlob(pbf.readData(h.datasize));
 *     parsePrimitiveBlock(raw, handlers);
 *   }
 *   pbf.close();
 *
 * `skipData` only advances the file offset, so blocks we do not care about
 * are never read or inflated.
 */
export function openPbf(path) {
  const fd = fs.openSync(path, 'r');
  const size = fs.fstatSync(fd).size;
  let pos = 0;
  const lenBuf = Buffer.allocUnsafe(4);

  const readInto = (buf, len) => {
    let off = 0;
    while (off < len) {
      const n = fs.readSync(fd, buf, off, len - off, pos);
      if (n <= 0) throw new Error(`pbf: unexpected EOF at byte ${pos} of ${path}`);
      off += n;
      pos += n;
    }
  };

  return {
    path,
    size,
    bytesRead() {
      return pos;
    },
    nextHeader() {
      if (pos >= size) return null;
      readInto(lenBuf, 4);
      const headerLen = lenBuf.readInt32BE(0);
      if (headerLen <= 0 || headerLen > 1 << 16) {
        throw new Error(`pbf: implausible BlobHeader length ${headerLen} at byte ${pos}`);
      }
      const headerBuf = Buffer.allocUnsafe(headerLen);
      readInto(headerBuf, headerLen);
      const r = new Reader(headerBuf);
      let type = null;
      let datasize = 0;
      while (!r.eof) {
        const tag = r.varint();
        const field = tag >>> 3;
        const wire = tag & 7;
        if (field === 1 && wire === 2) type = r.string();
        else if (field === 3 && wire === 0) datasize = r.varint();
        else r.skip(wire);
      }
      return { type, datasize };
    },
    readData(datasize) {
      const buf = Buffer.allocUnsafe(datasize);
      readInto(buf, datasize);
      return buf;
    },
    skipData(datasize) {
      pos += datasize;
    },
    close() {
      fs.closeSync(fd);
    },
  };
}

/** Inflate a Blob message (raw, zlib, or an explicit unsupported error). */
export function decodeBlob(buf) {
  const r = new Reader(buf);
  let raw = null;
  let zlibData = null;
  let rawSize = 0;
  let other = null;
  while (!r.eof) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) raw = r.bytes();
    else if (field === 2 && wire === 0) rawSize = r.varint();
    else if (field === 3 && wire === 2) zlibData = r.bytes();
    else if (field === 4) {
      other = 'lzma';
      r.skip(wire);
    } else if (field === 6) {
      other = 'lz4';
      r.skip(wire);
    } else if (field === 7) {
      other = 'zstd';
      r.skip(wire);
    } else r.skip(wire);
  }
  if (raw) return raw;
  if (zlibData) {
    const out = zlib.inflateSync(zlibData);
    if (rawSize && out.length !== rawSize) {
      throw new Error(`pbf: blob inflated to ${out.length} bytes, expected ${rawSize}`);
    }
    return out;
  }
  throw new Error(`pbf: unsupported blob compression (${other ?? 'unknown'})`);
}
