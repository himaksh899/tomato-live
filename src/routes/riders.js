'use strict';
const express = require('express');
const store = require('../store');
const { auth } = require('../auth');
const { badRequest, notFound } = require('../errors');
const dispatch = require('../dispatch');
const tracking = require('../tracking');
const { etaSeconds } = require('../geo');

const router = express.Router();
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

function checkRiderAccess(req, riderId) {
  if (req.user.role === 'admin') return;
  if (req.user.role === 'rider' && req.user.id === riderId) return;
  const e = new Error('Only the rider themselves or an admin can do this');
  e.status = 403; e.code = 'FORBIDDEN'; throw e;
}

// POST /api/riders/:id/location
router.post('/:id/location', auth, (req, res, next) => {
  try {
    checkRiderAccess(req, req.params.id);
    const rider = store.getRider(req.params.id);
    if (!rider) throw notFound('Rider not found');
    const b = req.body || {};
    const lat = num(b.lat ?? b.latitude);
    const lng = num(b.lng ?? b.longitude);
    if (lat == null || lng == null) throw badRequest('lat and lng are required');
    const prevLat = rider.lat;
    const prevLng = rider.lng;
    rider.lat = lat; rider.lng = lng; rider.last_seen = Date.now();
    store.indexRiderLocation(rider, prevLat, prevLng); // keep the spatial index in step
    // Live tracking: push updated location + ETA to subscribers of each
    // order this rider is carrying.
    for (const order of store.orders.values()) {
      if (order.assigned_rider_id === req.params.id && (order.status === 'READY' || order.status === 'PICKED_UP')) {
        order.eta_seconds = etaSeconds(lat, lng, order.delivery_lat, order.delivery_lng);
        tracking.publish(order.id, {
          type: 'location',
          order_id: order.id,
          status: order.status,
          rider: { id: req.params.id, lat, lng },
          eta_seconds: order.eta_seconds,
        });
      }
    }
    res.json({ ok: true, rider_id: req.params.id, online: true });
  } catch (e) {
    if (e.status === 403) return res.status(403).json({ error: { code: 'FORBIDDEN', message: e.message } });
    next(e);
  }
});

// GET /api/riders/:id/offers
router.get('/:id/offers', auth, (req, res, next) => {
  try {
    checkRiderAccess(req, req.params.id);
    const now = Date.now();
    const offers = [];
    for (const o of store.offers.values()) {
      if (o.rider_id === req.params.id && o.status === 'pending' && o.expires_at > now) {
        offers.push({ offer_id: o.offer_id, order_id: o.order_id });
      }
    }
    res.json({ offers });
  } catch (e) {
    if (e.status === 403) return res.status(403).json({ error: { code: 'FORBIDDEN', message: e.message } });
    next(e);
  }
});

// POST /api/riders/:id/offers/:offerId/accept — atomic (see dispatch.acceptOffer)
router.post('/:id/offers/:offerId/accept', auth, (req, res, next) => {
  try {
    checkRiderAccess(req, req.params.id);
    const result = dispatch.acceptOffer(req.params.id, req.params.offerId);
    if (result.error) {
      return res.status(result.error.status).json({ error: { code: result.error.code, message: result.error.message } });
    }
    res.json({ ok: true, order_id: result.order_id, rider_id: result.rider_id, status: result.status, ...(result.batch_offer ? { batch_offer: result.batch_offer } : {}) });
  } catch (e) {
    if (e.status === 403) return res.status(403).json({ error: { code: 'FORBIDDEN', message: e.message } });
    next(e);
  }
});

module.exports = router;
