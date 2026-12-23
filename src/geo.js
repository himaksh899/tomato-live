'use strict';
// Haversine distance + ETA. Speed: 30 km/h = 8.33 m/s (urban rider average).
const R = 6371000;
const SPEED_MPS = 8.33;

function toRad(d) { return (d * Math.PI) / 180; }

function haversineMeters(lat1, lng1, lat2, lng2) {
  if ([lat1, lng1, lat2, lng2].some((v) => v == null || Number.isNaN(Number(v)))) return null;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function etaSeconds(lat1, lng1, lat2, lng2) {
  const d = haversineMeters(lat1, lng1, lat2, lng2);
  if (d == null) return null;
  return Math.round(d / SPEED_MPS);
}

module.exports = { haversineMeters, etaSeconds, SPEED_MPS };
