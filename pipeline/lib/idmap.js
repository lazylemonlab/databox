/**
 * Compact open-addressing map: OSM node id -> (lat, lon).
 *
 * A plain JS `Map` with 20M numeric keys costs ~1 GB of heap for the
 * all-India extract. This typed-array table stores the same data in ~8-12
 * bytes per slot (ids as float64, coordinates as int32 micro-degree-ish
 * 1e-7 fixed point) so the node pass stays comfortably inside a small box.
 *
 * Only node ids referenced by a candidate way/relation are ever inserted.
 */
export class IdMap {
  constructor(expected = 1024) {
    let cap = 1024;
    const want = Math.max(1024, Math.ceil(expected * 1.6));
    while (cap < want) cap *= 2;
    this._alloc(cap);
  }

  _alloc(cap) {
    this.cap = cap;
    this.mask = cap - 1;
    this.keys = new Float64Array(cap).fill(-1);
    this.lat = new Int32Array(cap);
    this.lon = new Int32Array(cap);
    this.found = new Uint8Array(cap);
    this.size = 0;
  }

  _slot(id) {
    const lo = id | 0;
    const hi = Math.floor(id / 4294967296);
    const h = (Math.imul(lo, 0x9e3779b1) ^ Math.imul(hi + 0x85ebca6b, 0xc2b2ae35)) >>> 0;
    let i = h & this.mask;
    const keys = this.keys;
    for (;;) {
      const k = keys[i];
      if (k === id) return i;
      if (k === -1) return -i - 1;
      i = (i + 1) & this.mask;
    }
  }

  _rehash() {
    const old = { keys: this.keys, lat: this.lat, lon: this.lon, found: this.found };
    this._alloc(this.cap * 2);
    for (let i = 0; i < old.keys.length; i += 1) {
      const k = old.keys[i];
      if (k === -1) continue;
      const slot = this._slot(k);
      const j = slot >= 0 ? slot : -slot - 1;
      this.keys[j] = k;
      this.lat[j] = old.lat[i];
      this.lon[j] = old.lon[i];
      this.found[j] = old.found[i];
      this.size += 1;
    }
  }

  /** Reserve a slot for `id` (coordinates filled in later by `set`). */
  reserve(id) {
    if (this.size * 10 >= this.cap * 6) this._rehash();
    const slot = this._slot(id);
    if (slot >= 0) return;
    const j = -slot - 1;
    this.keys[j] = id;
    this.found[j] = 0;
    this.size += 1;
  }

  has(id) {
    return this._slot(id) >= 0;
  }

  /** Store coordinates only if `id` was reserved; returns true on hit. */
  setIfPresent(id, lat, lon) {
    const slot = this._slot(id);
    if (slot < 0) return false;
    this.lat[slot] = Math.round(lat * 1e7);
    this.lon[slot] = Math.round(lon * 1e7);
    this.found[slot] = 1;
    return true;
  }

  /** @returns {{lat:number, lon:number}|null} */
  get(id) {
    const slot = this._slot(id);
    if (slot < 0 || this.found[slot] === 0) return null;
    return { lat: this.lat[slot] / 1e7, lon: this.lon[slot] / 1e7 };
  }
}

/** Growable Float64Array, used for node-ref pools and id lists. */
export class F64Pool {
  constructor(capacity = 1 << 16) {
    this.arr = new Float64Array(capacity);
    this.length = 0;
  }

  push(v) {
    if (this.length === this.arr.length) {
      const next = new Float64Array(this.arr.length * 2);
      next.set(this.arr);
      this.arr = next;
    }
    this.arr[this.length] = v;
    this.length += 1;
  }

  /** Sorted, de-duplicated COPY of the pool (the pool itself is untouched). */
  copySortedUnique() {
    const copy = new Float64Array(this.length);
    copy.set(this.arr.subarray(0, this.length));
    copy.sort();
    let w = 0;
    for (let i = 0; i < copy.length; i += 1) {
      if (i === 0 || copy[i] !== copy[i - 1]) copy[w++] = copy[i];
    }
    return copy.subarray(0, w);
  }
}
