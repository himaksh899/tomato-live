'use strict';
const express = require('express');
const store = require('../store');
const { auth } = require('../auth');
const { etaSeconds, haversineMeters } = require('../geo');

const router = express.Router();

// POST /api/support/ask — grounded ONLY in real order data. Never invents a status.
router.post('/ask', auth, (req, res) => {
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
    });
  }
  const order = store.orders.get(orderId);
  const rider = order.assigned_rider_id ? store.getRider(order.assigned_rider_id) : null;
  let eta = null;
  let distanceM = null;
  if (rider && rider.lat != null) {
    distanceM = haversineMeters(rider.lat, rider.lng, order.delivery_lat, order.delivery_lng);
    eta = etaSeconds(rider.lat, rider.lng, order.delivery_lat, order.delivery_lng);
    order.eta_seconds = eta;
  }

  // Delay classification from real data only.
  let delay_reason = 'ON_TIME';
  if (order.payment_status !== 'paid') delay_reason = 'PAYMENT_PENDING';
  else if (order.status === 'READY' && !order.assigned_rider_id) delay_reason = 'NO_RIDER_YET';
  else if (order.status === 'PLACED' || order.status === 'ACCEPTED') delay_reason = 'RESTAURANT_PREP';
  else if (rider && eta != null && eta > 600) delay_reason = 'RIDER_EN_ROUTE_FAR';
  else if (order.status === 'PICKED_UP' && order.picked_up_at &&
    Date.now() - new Date(order.picked_up_at).getTime() > 15 * 60 * 1000) delay_reason = 'RIDER_DELAYED';
  else if (order.status === 'READY' && order.ready_at &&
    Date.now() - new Date(order.ready_at).getTime() > 10 * 60 * 1000 && !order.assigned_rider_id) delay_reason = 'NO_RIDER_YET';

  const q = question.toLowerCase();
  let answer;
  if (order.status === 'DELIVERED') {
    answer = `Your order ${order.id} has been delivered.`;
  } else if (q.includes('late') || q.includes('why')) {
    const reasonText = {
      PAYMENT_PENDING: 'payment has not succeeded yet, so the restaurant cannot accept the order',
      NO_RIDER_YET: 'no rider has been assigned yet',
      RESTAURANT_PREP: 'the restaurant is still preparing your food',
      RIDER_EN_ROUTE_FAR: `your rider is ${distanceM != null ? Math.round(distanceM) + ' m' : 'far'} away`,
      RIDER_DELAYED: 'your rider has been on the way for over 15 minutes',
      ON_TIME: 'your order is on track',
    }[delay_reason];
    answer = `Your order ${order.id} is ${order.status}. It is delayed because ${reasonText}.` +
      (eta != null ? ` Current ETA is ${eta} seconds.` : '');
  } else {
    // "where is my order?"
    if (rider && rider.lat != null) {
      answer = `Your order ${order.id} is ${order.status}. Your rider is ` +
        `${distanceM != null ? Math.round(distanceM) + ' m' : ''} away from your delivery location` +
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
    order_id: order.id,
    status: order.status,
    eta_seconds: eta,
    delay_reason,
    rider_id: order.assigned_rider_id || null,
  });
});

module.exports = router;
