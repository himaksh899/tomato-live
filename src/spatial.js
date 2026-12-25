'use strict';
// Degree-grid spatial index for rider locations (M3).
// Same job as Redis GEO's geohash cells: O(1) work per location ping, and a
// nearest-rider query that only looks at riders in cells near the point
// instead of scanning every rider. Cell ~5 km; a query covers the radius
// plus one extra ring of cells, so a rider inside the radius can never be
// missed — the dispatcher still checks the exact haversine distance for
// every candidate it gets back, so the index can only narrow the scan,
// never change the answer.
const CELL_LAT = 0.045; // ~5.0 km
const CELL_LNG = 0.045; // ~4.9 km at lat 13
const METERS_PER_DEG_LAT = 111320;

function cellKey(lat, lng) {
  return `${Math.floor(lat / CELL_LAT)},${Math.floor(lng / CELL_LNG)}`;
}

class SpatialIndex {
  constructor() {
    this.cells = new Map(); // "latCell,lngCell" -> Set<riderId>
  }

  // Move a rider from its previous position (or null) to a new one (or null).
  update(riderId, prev, next) {
    if (prev && prev.lat != null && prev.lng != null) {
      const s = this.cells.get(cellKey(prev.lat, prev.lng));
      if (s) {
        s.delete(riderId);
        if (s.size === 0) this.cells.delete(cellKey(prev.lat, prev.lng));
      }
    }
    if (next && next.lat != null && next.lng != null) {
      const k = cellKey(next.lat, next.lng);
      if (!this.cells.has(k)) this.cells.set(k, new Set());
      this.cells.get(k).add(riderId);
    }
  }

  // Rider ids in cells covering a circle of radiusM around (lat, lng).
  nearby(lat, lng, radiusM) {
    const latCells = Math.ceil(radiusM / (METERS_PER_DEG_LAT * CELL_LAT)) + 1;
    const lngMetersPerDeg = METERS_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
    const lngCells = Math.ceil(radiusM / (lngMetersPerDeg * CELL_LNG)) + 1;
    const baseLat = Math.floor(lat / CELL_LAT);
    const baseLng = Math.floor(lng / CELL_LNG);
    const out = new Set();
    for (let i = -latCells; i <= latCells; i++) {
      for (let j = -lngCells; j <= lngCells; j++) {
        const s = this.cells.get(`${baseLat + i},${baseLng + j}`);
        if (s) for (const id of s) out.add(id);
      }
    }
    return out;
  }
}

module.exports = { SpatialIndex, cellKey, CELL_LAT, CELL_LNG };
