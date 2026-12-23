'use strict';
const express = require('express');
const crypto = require('crypto');
const store = require('../store');

const router = express.Router();
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const MAX_SKEW_S = 5 * 60;

// This router is mounted with express.raw() in app.js (before json parsing),
// so req.body is a Buffer of the exact raw body.
router.post('/webhook', (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  const sigHeader = req.headers['x-signature'] || '';
  const m = String(sigHeader).match(/t=(\d+),v1=([0-9a-fA-F]+)/);
  if (!m) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing or malformed X-Signature' } });
  const [, tStr, v1] = m;
  const t = Number(tStr);
  if (Math.abs(Date.now() / 1000 - t) > MAX_SKEW_S) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Stale webhook timestamp' } });
  }
  const expected = crypto.createHmac('sha256', SECRET).update(`${tStr}.${raw}`).digest('hex');
  const a = Buffer.from(v1.toLowerCase());
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid webhook signature' } });
  }
  let event;
  try { event = JSON.parse(raw); } catch (e) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid JSON body' } });
  }
  // Idempotent processing: replayed webhook id -> 200 duplicate, NO state change.
  if (event.id && store.processedWebhooks.has(event.id)) {
    return res.json({ ok: true, duplicate: true });
  }
  if (event.type !== 'payment.succeeded') {
    if (event.id) store.processedWebhooks.set(event.id, { received_at: store.nowIso() });
    return res.json({ ok: true, ignored: true });
  }
  const orderId = event.data && event.data.order_id;
  const order = orderId && store.orders.get(orderId);
  if (order) {
    order.payment_status = 'paid';
    order.updated_at = store.nowIso();
  }
  if (event.id) store.processedWebhooks.set(event.id, { order_id: orderId || null, received_at: store.nowIso() });
  return res.json({ ok: true });
});

module.exports = router;
