/** Geometry helpers: distance, rounding, centroids, spatial grid index. */

const EARTH_R = 6371008.8;
const DEG = Math.PI / 180;
export const METERS_PER_DEG_LAT = 111320;

export function haversineM(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * DEG;
  const dLon = (lon2 - lon1) * DEG;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** 5 decimal places == ~1.1 m. */
export function round5(v) {
  return Math.round(v * 1e5) / 1e5;
}

export function insideBbox(lat, lon, bbox) {
  return lat >= bbox[0] && lat <= bbox[2] && lon >= bbox[1] && lon <= bbox[3];
}

/**
 * Centroid of a point list stored as a flat [lat, lon, lat, lon, ...] array.
 * Closed rings (n >= 4, first == last) use the shoelace centroid so that a
 * long thin polygon does not drift to its vertex average; open lines and
 * degenerate rings fall back to the mean of their points.
 */
export function centroidOfPoints(pts, n) {
  if (n === 0) return null;
  const closed =
    n >= 4 &&
    Math.abs(pts[0] - pts[2 * (n - 1)]) < 1e-9 &&
    Math.abs(pts[1] - pts[2 * (n - 1) + 1]) < 1e-9;
  if (closed) {
    let meanLat = 0;
    for (let i = 0; i < n; i += 1) meanLat += pts[2 * i];
    meanLat /= n;
    const kx = Math.cos(meanLat * DEG);
    let area2 = 0;
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < n - 1; i += 1) {
      const y0 = pts[2 * i];
      const x0 = pts[2 * i + 1] * kx;
      const y1 = pts[2 * (i + 1)];
      const x1 = pts[2 * (i + 1) + 1] * kx;
      const cross = x0 * y1 - x1 * y0;
      area2 += cross;
      cx += (x0 + x1) * cross;
      cy += (y0 + y1) * cross;
    }
    if (Math.abs(area2) > 1e-13) {
      const cLat = cy / (3 * area2);
      const cLon = cx / (3 * area2) / kx;
      if (Number.isFinite(cLat) && Number.isFinite(cLon)) return { lat: cLat, lon: cLon, area2 };
    }
  }
  let sy = 0;
  let sx = 0;
  for (let i = 0; i < n; i += 1) {
    sy += pts[2 * i];
    sx += pts[2 * i + 1];
  }
  return { lat: sy / n, lon: sx / n, area2: 0 };
}

/**
 * Spatial hash grid over points, used for "nearest area" lookups.
 * Cells are `cellDeg` wide; search expands ring by ring and stops as soon as
 * the best hit cannot be beaten.
 */
export class GridIndex {
  constructor(cellDeg = 0.05) {
    this.cell = cellDeg;
    this.cells = new Map();
    this.size = 0;
  }

  _k(cy, cx) {
    // Offsets keep the key unique for negative cell coordinates too.
    return (cy + 4096) * 8388608 + (cx + 4194304);
  }

  insert(item, lat, lon) {
    const cy = Math.floor(lat / this.cell);
    const cx = Math.floor(lon / this.cell);
    const k = this._k(cy, cx);
    let bucket = this.cells.get(k);
    if (!bucket) {
      bucket = [];
      this.cells.set(k, bucket);
    }
    bucket.push({ item, lat, lon });
    this.size += 1;
  }

  /**
   * Every inserted point within `radiusM` of (lat, lon), as
   * `{ item, lat, lon, distM }` entries (unsorted).
   */
  near(lat, lon, radiusM) {
    if (this.size === 0) return [];
    const dLat = radiusM / METERS_PER_DEG_LAT;
    const cosLat = Math.max(0.01, Math.cos(lat * DEG));
    const dLon = dLat / cosLat;
    const cy0 = Math.floor((lat - dLat) / this.cell);
    const cy1 = Math.floor((lat + dLat) / this.cell);
    const cx0 = Math.floor((lon - dLon) / this.cell);
    const cx1 = Math.floor((lon + dLon) / this.cell);
    const out = [];
    for (let cy = cy0; cy <= cy1; cy += 1) {
      for (let cx = cx0; cx <= cx1; cx += 1) {
        const bucket = this.cells.get(this._k(cy, cx));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i += 1) {
          const cand = bucket[i];
          const d = haversineM(lat, lon, cand.lat, cand.lon);
          if (d <= radiusM) out.push({ item: cand.item, lat: cand.lat, lon: cand.lon, distM: d });
        }
      }
    }
    return out;
  }

  /**
   * @param {object} opts { maxDistM, filter, maxRadiusDeg }
   * @returns {{item:any, lat:number, lon:number, distM:number}|null}
   */
  nearest(lat, lon, opts = {}) {
    const { maxDistM = Infinity, filter = null, maxRadiusDeg = 5 } = opts;
    if (this.size === 0) return null;
    const cell = this.cell;
    const cy0 = Math.floor(lat / cell);
    const cx0 = Math.floor(lon / cell);
    const maxRing = Math.max(1, Math.ceil(maxRadiusDeg / cell));
    const cosLat = Math.max(0.01, Math.cos(lat * DEG));
    let best = null;
    let bestD = Infinity;

    for (let ring = 0; ring <= maxRing; ring += 1) {
      if (best && ring > 0) {
        const lowerBound = (ring - 1) * cell * METERS_PER_DEG_LAT * cosLat;
        if (bestD <= lowerBound) break;
      }
      for (let dy = -ring; dy <= ring; dy += 1) {
        for (let dx = -ring; dx <= ring; dx += 1) {
          if (Math.max(Math.abs(dy), Math.abs(dx)) !== ring) continue;
          const bucket = this.cells.get(this._k(cy0 + dy, cx0 + dx));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i += 1) {
            const cand = bucket[i];
            const d = haversineM(lat, lon, cand.lat, cand.lon);
            if (d >= bestD) continue;
            if (d > maxDistM) continue;
            if (filter && !filter(cand.item)) continue;
            best = cand;
            bestD = d;
          }
        }
      }
      if (bestD <= maxDistM && best && ring >= 1) {
        const nextLower = ring * cell * METERS_PER_DEG_LAT * cosLat;
        if (bestD <= nextLower) break;
      }
    }
    if (!best) return null;
    return { item: best.item, lat: best.lat, lon: best.lon, distM: bestD };
  }
}
