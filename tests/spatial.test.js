'use strict';
// Property tests for the grid spatial index (M3): the index may return extra
// riders, but it must NEVER miss a rider who is actually inside the radius —
// dispatch re-checks the exact haversine distance, so a false negative is
// the only failure that could change an answer.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SpatialIndex } = require('../src/spatial');
const { haversineMeters } = require('../src/geo');

function rndIn(range, center = 12.9716) {
  return center + (Math.random() * 2 - 1) * range;
}

test('nearby() never misses a rider inside the radius (randomised, brute-force checked)', () => {
  for (let round = 0; round < 50; round++) {
    const idx = new SpatialIndex();
    const riders = [];
    for (let i = 0; i < 200; i++) {
      const lat = rndIn(0.09);
      const lng = rndIn(0.09, 77.5946);
      idx.update(`r${i}`, null, { lat, lng });
      riders.push({ id: `r${i}`, lat, lng });
    }
    const qLat = rndIn(0.05);
    const qLng = rndIn(0.05, 77.5946);
    const radius = 1000 + Math.random() * 7000; // 1–8 km
    const got = idx.nearby(qLat, qLng, radius);
    for (const r of riders) {
      const d = haversineMeters(qLat, qLng, r.lat, r.lng);
      if (d != null && d <= radius) {
        assert.ok(got.has(r.id), `rider ${r.id} at ${Math.round(d)}m missed (radius ${Math.round(radius)}m)`);
      }
    }
  }
});

test('update() moves a rider between cells; old cell no longer returns them', () => {
  const idx = new SpatialIndex();
  idx.update('r1', null, { lat: 12.9716, lng: 77.5946 });
  assert.ok(idx.nearby(12.9716, 77.5946, 1000).has('r1'));
  idx.update('r1', { lat: 12.9716, lng: 77.5946 }, { lat: 13.5, lng: 78.0 });
  assert.ok(!idx.nearby(12.9716, 77.5946, 1000).has('r1'), 'rider still found at old position');
  assert.ok(idx.nearby(13.5, 78.0, 1000).has('r1'), 'rider not found at new position');
  idx.update('r1', { lat: 13.5, lng: 78.0 }, null);
  assert.ok(!idx.nearby(13.5, 78.0, 1000).has('r1'), 'rider still found after removal');
});
