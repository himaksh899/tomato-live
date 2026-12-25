'use strict';
// Async dispatch worker (M4).
// - HTTP never dispatches inline: READY enqueues a job; this worker drains it.
// - Per-order lock (orderLocks Set) so two worker runs / re-queues can never
//   create two live offers for one order.
// - Nearest available rider, radius expansion 3 -> 5 -> 8 km.
// - Surge-aware: if readyOrders / onlineRiders > 1.5, start at 5 km.
// - Batching bonus: a rider already carrying an order from the SAME restaurant
//   with capacity left and delivery within 1.5 km scores first; and on accept,
//   a second READY order from the same restaurant nearby is offered to the
//   same rider as a real 2-order batch (see maybeBatchOffer).
// - Offers expire after 30 s; the sweeper marks the rider declined-for-order
//   and re-queues dispatch for the next nearest rider.
// - Location store: rider pings go into a grid spatial index
//   (src/spatial.js — the same job as Redis GEO's geohash cells), so
//   findCandidates scans only riders near the delivery point instead of
//   every rider; the exact haversine distance is still checked per
//   candidate. A real Redis GEO / PostGIS would replace the index behind
//   the same helpers (see ARCHITECTURE.md).
const store = require('./store');
const { haversineMeters, etaSeconds } = require('./geo');
const tracking = require('./tracking');

const OFFER_TTL_MS = 30 * 1000;
const queue = []; // order ids, FIFO

function enqueueDispatch(orderId) {
  if (!queue.includes(orderId)) queue.push(orderId);
}

function liveOfferForOrder(orderId) {
  for (const o of store.offers.values()) {
    if (o.order_id === orderId && o.status === 'pending' && o.expires_at > Date.now()) return o;
  }
  return null;
}

function readyOrderCount() {
  let n = 0;
  for (const o of store.orders.values()) if (o.status === 'READY' && !o.assigned_rider_id) n++;
  return n;
}
function onlineRiderCount() {
  let n = 0;
  for (const r of store.riders.values()) if (store.isOnline(r)) n++;
  return n;
}

function findCandidates(order) {
  const declined = store.declinedByOrder.get(order.id) || new Set();
  const online = [];
  // Only riders in grid cells covering the 8 km max radius — never a full scan.
  for (const riderId of store.nearbyRiderIds(order.delivery_lat, order.delivery_lng, 8000)) {
    const r = store.riders.get(riderId);
    if (!r) continue;
    if (!store.isOnline(r)) continue;
    if (declined.has(r.id)) continue;
    if (store.activeAssignments(r.id) >= r.capacity) continue;
    const dist = haversineMeters(r.lat, r.lng, order.delivery_lat, order.delivery_lng);
    if (dist == null) continue;
    online.push({ rider: r, dist });
  }
  return online;
}

// Batching: rider already carrying an order from the same restaurant whose
// delivery is within 1.5 km of this order's delivery.
function batchScore(riderId, order) {
  for (const o of store.orders.values()) {
    if (o.assigned_rider_id === riderId && o.restaurant_id === order.restaurant_id &&
        (o.status === 'READY' || o.status === 'PICKED_UP')) {
      const d = haversineMeters(o.delivery_lat, o.delivery_lng, order.delivery_lat, order.delivery_lng);
      if (d != null && d <= 1500) return 0; // sort first
    }
  }
  return 1;
}

function dispatchOne(orderId) {
  const order = store.orders.get(orderId);
  if (!order) return;
  if (order.status !== 'READY') return;
  if (order.assigned_rider_id) return;
  if (liveOfferForOrder(orderId)) return;
  if (store.orderLocks.has(orderId)) return;
  store.orderLocks.add(orderId);
  try {
    const candidates = findCandidates(order);
    if (candidates.length === 0) return; // no rider: stays READY, re-queued by sweeper
    const surge = onlineRiderCount() > 0 && (readyOrderCount() / onlineRiderCount()) > 1.5;
    const radii = surge ? [5000, 8000] : [3000, 5000, 8000];
    let chosen = null;
    for (const radius of radii) {
      const within = candidates.filter((c) => c.dist <= radius);
      if (within.length === 0) continue;
      within.sort((a, b) => {
        const ba = batchScore(a.rider.id, order);
        const bb = batchScore(b.rider.id, order);
        if (ba !== bb) return ba - bb;
        return a.dist - b.dist;
      });
      chosen = within[0];
      break;
    }
    if (!chosen) return;
    const offer = {
      offer_id: store.newId(),
      order_id: order.id,
      rider_id: chosen.rider.id,
      expires_at: Date.now() + OFFER_TTL_MS,
      status: 'pending',
      surge: !!surge,
      distance_m: Math.round(chosen.dist),
      created_at: store.nowIso(),
    };
    store.offers.set(offer.offer_id, offer);
    tracking.publish(order.id, { type: 'offer', order_id: order.id, rider_id: offer.rider_id, offer_id: offer.offer_id, surge: offer.surge });
  } finally {
    store.orderLocks.delete(orderId);
  }
}

// Worker: drain queue sequentially every 100 ms.
function startWorker() {
  setInterval(() => {
    while (queue.length > 0) {
      const id = queue.shift();
      try { dispatchOne(id); } catch (e) { console.error('dispatch error', e); }
    }
  }, 100).unref();
}

// Sweeper every 1 s: expire offers >30 s, decline that rider for the order,
// re-queue dispatch for the next nearest rider. Also re-queue READY orders
// with no live offer and no rider (e.g. a rider came online since).
function startSweeper() {
  setInterval(() => {
    const now = Date.now();
    for (const offer of [...store.offers.values()]) {
      if (offer.status === 'pending' && offer.expires_at <= now) {
        offer.status = 'expired';
        const order = store.orders.get(offer.order_id);
        if (order && order.status === 'READY' && !order.assigned_rider_id) {
          if (!store.declinedByOrder.has(order.id)) store.declinedByOrder.set(order.id, new Set());
          store.declinedByOrder.get(order.id).add(offer.rider_id);
          enqueueDispatch(order.id);
        }
      }
    }
    for (const order of store.orders.values()) {
      if (order.status === 'READY' && !order.assigned_rider_id && !liveOfferForOrder(order.id)) {
        enqueueDispatch(order.id);
      }
    }
  }, 1000).unref();
}

// Batching bonus (real 2-order batch): after a rider accepts an order, look
// for a second READY order from the SAME restaurant whose delivery is within
// 1.5 km of the first order's delivery. If one exists and the rider still has
// capacity, offer it to the same rider (30 s TTL, same accept path) so one
// rider carries both orders on one route. If the dispatcher already offered
// that second order to the same rider independently, the existing offer is
// returned as the batch instead of creating a duplicate. An order with a
// live offer to a different rider, or one this rider already declined, is
// skipped.
function findBatchableOrder(riderId, firstOrder) {
  for (const o of store.orders.values()) {
    if (o.id === firstOrder.id) continue;
    if (o.status !== 'READY' || o.assigned_rider_id) continue;
    if (o.restaurant_id !== firstOrder.restaurant_id) continue;
    const declined = store.declinedByOrder.get(o.id);
    if (declined && declined.has(riderId)) continue;
    const d = haversineMeters(firstOrder.delivery_lat, firstOrder.delivery_lng, o.delivery_lat, o.delivery_lng);
    if (d == null || d > 1500) continue;
    const live = liveOfferForOrder(o.id);
    if (live) {
      if (live.rider_id === riderId) return { order: o, existingOffer: live };
      continue; // offered to a different rider
    }
    return { order: o, existingOffer: null };
  }
  return null;
}

function maybeBatchOffer(riderId, firstOrder) {
  if (store.activeAssignments(riderId) >= store.getRider(riderId).capacity) return null;
  const found = findBatchableOrder(riderId, firstOrder);
  if (!found) return null;
  if (found.existingOffer) {
    // Already offered to this rider by normal dispatch — reuse it as the batch.
    return { offer_id: found.existingOffer.offer_id, order_id: found.order.id, already_offered: true };
  }
  const second = found.order;
  const offer = {
    offer_id: store.newId(),
    order_id: second.id,
    rider_id: riderId,
    expires_at: Date.now() + OFFER_TTL_MS,
    status: 'pending',
    surge: false,
    distance_m: null,
    batched: true,
    batch_of: firstOrder.id,
    created_at: store.nowIso(),
  };
  store.offers.set(offer.offer_id, offer);
  tracking.publish(second.id, { type: 'offer', order_id: second.id, rider_id: riderId, offer_id: offer.offer_id, batched: true });
  return { offer_id: offer.offer_id, order_id: second.id };
}

// Atomic accept: synchronous check-and-reserve with NO await between the
// check and the mutation, so parallel accepts cannot double-assign.
// (Node runs this whole function on one tick; nothing can interleave.)
function acceptOffer(riderId, offerId) {
  const offer = store.offers.get(offerId);
  if (!offer) return { error: { status: 404, code: 'NOT_FOUND', message: 'Offer not found' } };
  if (offer.rider_id !== riderId) return { error: { status: 403, code: 'FORBIDDEN', message: 'Offer belongs to another rider' } };
  if (offer.status === 'accepted') return { error: { status: 409, code: 'CONFLICT', message: 'Offer already accepted' } };
  if (offer.status !== 'pending' || offer.expires_at <= Date.now()) {
    offer.status = 'expired';
    return { error: { status: 409, code: 'OFFER_EXPIRED', message: 'Offer expired' } };
  }
  const order = store.orders.get(offer.order_id);
  if (!order) return { error: { status: 404, code: 'NOT_FOUND', message: 'Order not found' } };
  if (order.status !== 'READY') return { error: { status: 409, code: 'CONFLICT', message: `Order is ${order.status}, not READY` } };
  if (order.assigned_rider_id) return { error: { status: 409, code: 'CONFLICT', message: 'Order already assigned to another rider' } };
  const rider = store.getRider(riderId);
  if (!rider) return { error: { status: 404, code: 'NOT_FOUND', message: 'Rider not found' } };
  if (!store.isOnline(rider)) return { error: { status: 409, code: 'CONFLICT', message: 'Rider is offline' } };
  if (store.activeAssignments(riderId) >= rider.capacity) {
    return { error: { status: 409, code: 'CONFLICT', message: 'Rider at capacity' } };
  }
  // --- reserve (no await above or below until state is committed) ---
  offer.status = 'accepted';
  order.assigned_rider_id = riderId;
  order.updated_at = store.nowIso();
  order.eta_seconds = etaSeconds(rider.lat, rider.lng, order.delivery_lat, order.delivery_lng);
  // Expire any other live offers for this order (should not exist, safety net).
  for (const o of store.offers.values()) {
    if (o.order_id === order.id && o.offer_id !== offerId && o.status === 'pending') o.status = 'expired';
  }
  tracking.publishOrder(order, { rider: { id: riderId, lat: rider.lat, lng: rider.lng } });
  // Batching: offer a second same-restaurant order to this rider, if one is
  // ready nearby and the rider still has capacity.
  const batchOffer = maybeBatchOffer(riderId, order);
  return { ok: true, order_id: order.id, rider_id: riderId, status: order.status, batch_offer: batchOffer };
}

module.exports = {
  enqueueDispatch, dispatchOne, startWorker, startSweeper,
  liveOfferForOrder, acceptOffer, OFFER_TTL_MS, queue,
};
