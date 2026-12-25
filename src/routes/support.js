'use strict';
const express = require('express');
const store = require('../store');
const { auth } = require('../auth');
const { buildSnapshot } = require('../supportData');
const { askWithLlm } = require('../supportLlm');

const router = express.Router();

// POST /api/support/ask — grounded ONLY in real order data. Never invents a status.
// Two paths, one source of truth (supportData.buildSnapshot):
//  - LLM path (source 'llm_tools'): when GROQ_API_KEY is set, a Groq model
//    answers using ONLY the get_order tool, which reads the real order.
//  - Grounded path (source 'grounded'): deterministic lookup, used when no
//    key is set or the LLM call fails. Same response shape either way.
router.post('/ask', auth, async (req, res) => {
  const b = req.body || {};
  let orderId = b.order_id || b.orderId || req.query.order_id || req.query.orderId || null;
  const question = String(b.question || b.query || '');
  if (!orderId) {
    const m = question.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (m) orderId = m[0];
  }
  if (!orderId || !store.orders.has(orderId)) {
    return res.json({
      answer: 'I could not find an order with that id. Please check the order id and try again.',
      order_id: orderId || null, status: null, eta_seconds: null, delay_reason: null, rider_id: null,
      source: 'grounded',
    });
  }
  const order = store.orders.get(orderId);
  const snap = buildSnapshot(order);
  if (snap.eta_seconds != null) order.eta_seconds = snap.eta_seconds;

  // LLM path first (falls back to grounded on any failure).
  const llmAnswer = await askWithLlm({ orderId: order.id, question });
  if (llmAnswer) {
    return res.json({
      answer: llmAnswer,
      order_id: snap.order_id,
      status: snap.status,
      eta_seconds: snap.eta_seconds,
      delay_reason: snap.delay_reason,
      rider_id: snap.rider_id,
      source: 'llm_tools',
    });
  }

  // Grounded path: deterministic answer from the real snapshot.
  const eta = snap.eta_seconds;
  const distanceM = snap.distance_m;
  const delay_reason = snap.delay_reason;
  const rider = order.assigned_rider_id ? store.getRider(order.assigned_rider_id) : null;
  const q = question.toLowerCase();
  let answer;
  if (order.status === 'DELIVERED') {
    answer = `Your order ${order.id} has been delivered.`;
  } else if (q.includes('late') || q.includes('why')) {
    const reasonText = {
      PAYMENT_PENDING: 'payment has not succeeded yet, so the restaurant cannot accept the order',
      NO_RIDER_YET: 'no rider has been assigned yet',
      RESTAURANT_PREP: 'the restaurant is still preparing your food',
      RIDER_EN_ROUTE_FAR: `your rider is ${distanceM != null ? distanceM + ' m' : 'far'} away`,
      RIDER_DELAYED: 'your rider has been on the way for over 15 minutes',
      ON_TIME: 'your order is on track',
    }[delay_reason];
    answer = `Your order ${order.id} is ${order.status}. It is delayed because ${reasonText}.` +
      (eta != null ? ` Current ETA is ${eta} seconds.` : '');
  } else {
    // "where is my order?"
    if (rider && rider.lat != null) {
      answer = `Your order ${order.id} is ${order.status}. Your rider is ` +
        `${distanceM != null ? distanceM + ' m' : ''} away from your delivery location` +
        `${eta != null ? `, ETA ${eta} seconds` : ''}.`;
    } else if (order.assigned_rider_id) {
      answer = `Your order ${order.id} is ${order.status} and a rider has been assigned, but no live location is available yet.`;
    } else {
      answer = `Your order ${order.id} is ${order.status} and no rider has been assigned yet.` +
        (order.payment_status !== 'paid' ? ' Payment is still pending.' : '');
    }
  }

  res.json({
    answer,
    order_id: snap.order_id,
    status: snap.status,
    eta_seconds: snap.eta_seconds,
    delay_reason: snap.delay_reason,
    rider_id: snap.rider_id,
    source: 'grounded',
  });
});

module.exports = router;
