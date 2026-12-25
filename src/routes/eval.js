'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const store = require('../store');
const { signToken } = require('../auth');

const router = express.Router();
const EVAL_ENABLED = process.env.EVAL_ENABLED !== 'false'; // default true

// POST /api/eval/actors — test hook. Enabled when EVAL_ENABLED != "false".
// Scenario setup: reset every pre-existing rider to offline first, so a
// fresh scenario starts from a clean dispatch slate. Without this, riders
// from an earlier scenario (still within their 60 s online window) could
// take the first offer and block re-offer for its whole 30 s TTL, while a
// harness polling only its own new riders sees nothing.
router.post('/actors', async (req, res, next) => {
  try {
    if (!EVAL_ENABLED) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Eval endpoints are disabled' } });
    }
    for (const r of store.riders.values()) { store.removeRiderFromIndex(r); r.last_seen = null; }
    const b = req.body || {};
    const nRiders = Math.max(0, Math.min(1000, Number(b.riders) || 0));
    const nRestaurants = Math.max(0, Math.min(1000, Number(b.restaurants) || 0));
    const nCustomers = Math.max(0, Math.min(1000, Number(b.customers) || 0));
    const near = b.near || {};
    const baseLat = Number(near.lat) || 0;
    const baseLng = Number(near.lng) || 0;
    const capacity = Number(b.rider_capacity) || 2;
    const passwordHash = await bcrypt.hash('Eval123!', 10);
    const stamp = Date.now();

    const make = async (role, i, lat, lng) => {
      const user = store.createUser({
        name: `${role}-${stamp}-${i}`,
        email: `${role}-${stamp}-${i}@eval.local`,
        passwordHash,
        role,
      });
      if (role === 'rider') {
        const r = store.getRider(user.id);
        r.capacity = capacity;
        r.lat = lat; r.lng = lng; r.last_seen = Date.now();
        store.indexRiderLocation(r, null, null);
      }
      return { id: user.id, token: signToken(user), ...(role === 'rider' ? { capacity } : {}) };
    };
    // Scatter riders 0.3-2 km around `near` so nearest-rider dispatch is meaningful.
    const scatter = (minKm, maxKm) => {
      const angle = Math.random() * 2 * Math.PI;
      const distKm = minKm + Math.random() * (maxKm - minKm);
      return {
        lat: baseLat + (distKm / 111) * Math.cos(angle),
        lng: baseLng + (distKm / (111 * Math.cos((baseLat * Math.PI) / 180 || 1))) * Math.sin(angle),
      };
    };
    const riders = [];
    for (let i = 0; i < nRiders; i++) {
      const p = scatter(0.3, 2);
      riders.push(await make('rider', i, p.lat, p.lng));
    }
    const restaurants = [];
    for (let i = 0; i < nRestaurants; i++) {
      const p = scatter(0.1, 0.5);
      restaurants.push(await make('restaurant', i, p.lat, p.lng));
    }
    const customers = [];
    for (let i = 0; i < nCustomers; i++) {
      const p = scatter(0.1, 1);
      customers.push(await make('customer', i, p.lat, p.lng));
    }
    res.json({ riders, restaurants, customers });
  } catch (e) { next(e); }
});

module.exports = router;
