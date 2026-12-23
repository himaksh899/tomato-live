'use strict';
const express = require('express');
const store = require('../store');
const { auth, requireRole } = require('../auth');
const { badRequest, notFound, conflict } = require('../errors');
const dispatch = require('../dispatch');
const tracking = require('../tracking');
const { etaSeconds } = require('../geo');

const router = express.Router();

const LEGAL = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

// POST /api/orders — customer (any authenticated user in tests).
router.post('/', auth, async (req, res, next) => {
  try {
    const b = req.body || {};
    const restaurant_id = b.restaurant_id || b.restaurantId;
    const items = Array.isArray(b.items) ? b.items : [];
    let total = num(b.total);
    if (total == null && items.length) {
      total = items.reduce((s, it) => s + (num(it.price) || 0) * (num(it.quantity ?? it.qty) || 1), 0);
    }
    const delivery_lat = num(b.delivery_lat ?? b.deliveryLat ?? b.lat);
    const delivery_lng = num(b.delivery_lng ?? b.deliveryLng ?? b.lng);
    if (!restaurant_id) throw badRequest('restaurant_id is required');
    if (items.length === 0 && !(total > 0)) throw badRequest('items must be non-empty or total must be > 0');
    if (total == null || total <= 0) throw badRequest('total must be > 0');
    if (delivery_lat == null || delivery_lng == null) throw badRequest('delivery_lat and delivery_lng are required');

    // Idempotent creation: same key + same customer -> same order, 200.
    const key = req.headers['idempotency-key'];
    if (key) {
      const existingId = store.idempotency.get(`${req.user.id}:${key}`);
      if (existingId && store.orders.has(existingId)) {
        return res.status(200).json(store.orderPublic(store.orders.get(existingId)));
      }
    }

    const order = {
      id: store.newId(),
      status: 'PLACED',
      payment_status: 'unpaid',
      restaurant_id,
      customer_id: req.user.id,
      items: items.map((it) => ({
        name: it.name || 'item',
        price: num(it.price) || 0,
        quantity: num(it.quantity ?? it.qty) || 1,
      })),
      total,
      address: b.address || null,
      delivery_lat,
      delivery_lng,
      assigned_rider_id: null,
      eta_seconds: null,
      created_at: store.nowIso(),
      updated_at: store.nowIso(),
      ready_at: null,
      picked_up_at: null,
    };
    store.orders.set(order.id, order);
    if (key) store.idempotency.set(`${req.user.id}:${key}`, order.id);
    res.status(201).json(store.orderPublic(order));
  } catch (e) { next(e); }
});

// POST /api/orders/:id/status
router.post('/:id/status', auth, async (req, res, next) => {
  try {
    const order = store.orders.get(req.params.id);
    if (!order) throw notFound('Order not found');
    const { status } = req.body || {};
    if (!status || !Object.keys(LEGAL).includes(status)) throw badRequest('status must be a valid order status');
    const allowed = LEGAL[order.status] || [];
    if (!allowed.includes(status)) {
      throw conflict(`Cannot move order from ${order.status} to ${status}`, 'INVALID_TRANSITION');
    }
    // Role enforcement per transition.
    const role = req.user.role;
    if (status === 'ACCEPTED' || status === 'READY') {
      if (!(role === 'restaurant' || role === 'admin')) {
        const e = new Error('Only a restaurant or admin can set this status');
        e.status = 403; e.code = 'FORBIDDEN'; throw e;
      }
    } else if (status === 'PICKED_UP' || status === 'DELIVERED') {
      if (!(role === 'rider' || role === 'admin')) {
        const e = new Error('Only a rider or admin can set this status');
        e.status = 403; e.code = 'FORBIDDEN'; throw e;
      }
      // Only the assigned rider may pick up / deliver. (Previously, when no
      // rider was assigned yet, any rider passed this check — fixed.)
      if (role === 'rider' && order.assigned_rider_id !== req.user.id) {
        const e = new Error('Only the assigned rider can set this status');
        e.status = 403; e.code = 'FORBIDDEN'; throw e;
      }
    } else if (status === 'CANCELLED') {
      const isOwner = role === 'customer' && order.customer_id === req.user.id;
      if (!(isOwner || role === 'admin' || role === 'restaurant')) {
        const e = new Error('Only the customer, restaurant or admin can cancel');
        e.status = 403; e.code = 'FORBIDDEN'; throw e;
      }
    }
    // Payment gate: ACCEPTED blocked until payment succeeds.
    if (status === 'ACCEPTED' && order.payment_status !== 'paid') {
      throw conflict('Payment required before the order can be accepted', 'PAYMENT_REQUIRED');
    }
    order.status = status;
    order.updated_at = store.nowIso();
    if (status === 'READY') {
      order.ready_at = order.updated_at;
      // Async dispatch: enqueue, never dispatch inside the HTTP request.
      dispatch.enqueueDispatch(order.id);
    }
    if (status === 'PICKED_UP') order.picked_up_at = order.updated_at;
    if (status === 'DELIVERED') {
      const r = order.assigned_rider_id && store.getRider(order.assigned_rider_id);
      if (r) order.eta_seconds = 0;
    }
    tracking.publishOrder(order);
    res.json(store.orderPublic(order));
  } catch (e) {
    // Normalise role errors thrown above into the consistent format.
    if (e.status === 403 && e.code === 'FORBIDDEN') {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: e.message } });
    }
    next(e);
  }
});

// GET /api/orders/:id/track — SSE. Must be before GET /:id? No, distinct path, order fine.
router.get('/:id/track', auth, (req, res, next) => {
  try {
    const order = store.orders.get(req.params.id);
    if (!order) throw notFound('Order not found');
    const u = req.user;
    const allowed = u.role === 'admin' ||
      (u.role === 'customer' && order.customer_id === u.id) ||
      (u.role === 'rider' && order.assigned_rider_id === u.id) ||
      (u.role === 'restaurant' && order.restaurant_id === u.id);
    if (!allowed) {
      const e = new Error('You do not have access to track this order');
      e.status = 403; e.code = 'FORBIDDEN'; throw e;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const rider = order.assigned_rider_id && store.getRider(order.assigned_rider_id);
    const snapshot = {
      type: 'snapshot',
      order_id: order.id,
      status: order.status,
      rider: rider && rider.lat != null ? { id: rider.id, lat: rider.lat, lng: rider.lng } : null,
      eta_seconds: order.eta_seconds != null ? order.eta_seconds : null,
      reason: order.assigned_rider_id ? null : 'No rider assigned yet',
    };
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
    const unsubscribe = tracking.subscribe(order.id, res);
    const heartbeat = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch (e) {} }, 15000);
    req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
  } catch (e) {
    if (e.status === 403) return res.status(403).json({ error: { code: 'FORBIDDEN', message: e.message } });
    next(e);
  }
});

// GET /api/orders/:id
router.get('/:id', auth, (req, res, next) => {
  try {
    const order = store.orders.get(req.params.id);
    if (!order) throw notFound('Order not found');
    // Refresh ETA from live rider location.
    if (order.assigned_rider_id && order.status !== 'DELIVERED') {
      const r = store.getRider(order.assigned_rider_id);
      if (r && r.lat != null) {
        order.eta_seconds = etaSeconds(r.lat, r.lng, order.delivery_lat, order.delivery_lng);
      }
    }
    res.json(store.orderPublic(order));
  } catch (e) { next(e); }
});

module.exports = router;
