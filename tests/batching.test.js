'use strict';
// Unit tests for real 2-order batching (bonus): on accept, a second READY
// order from the same restaurant with a nearby delivery is offered to the
// same rider. No HTTP server here — the store + dispatch modules are driven
// directly so the test is deterministic (no worker/sweeper race).
// Each test uses its own spot on the map, so riders from earlier tests are
// never the nearest candidate for a later test's order.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const store = require('../src/store');
const dispatch = require('../src/dispatch');

let n = 0;

function makeRider(capacity, lat, lng) {
  const u = store.createUser({ name: `r${n}`, email: `r${n}@test.local`, passwordHash: 'x', role: 'rider' });
  n++;
  const r = store.getRider(u.id);
  r.capacity = capacity;
  r.lat = lat; r.lng = lng; r.last_seen = Date.now();
  store.indexRiderLocation(r, null, null);
  return r;
}

function makeOrder(restaurantId, customerId, delivery, status = 'READY') {
  const o = {
    id: store.newId(),
    status,
    total: 199,
    payment_status: 'paid',
    restaurant_id: restaurantId,
    customer_id: customerId,
    items: [{ name: 'Meal', price: 199, quantity: 1 }],
    delivery_lat: delivery.lat,
    delivery_lng: delivery.lng,
    assigned_rider_id: null,
    created_at: store.nowIso(),
    updated_at: store.nowIso(),
  };
  store.orders.set(o.id, o);
  return o;
}

function acceptFirstOffer(rider, order) {
  dispatch.dispatchOne(order.id);
  const offer = dispatch.liveOfferForOrder(order.id);
  assert.ok(offer, 'no offer created for first order');
  assert.equal(offer.rider_id, rider.id, 'offer went to a different rider');
  return dispatch.acceptOffer(rider.id, offer.offer_id);
}

test('batch: accepting one order offers a second same-restaurant nearby order to the same rider', () => {
  const rider = makeRider(2, 12.972, 77.595);
  const rest = `rest-${n}`;
  const cust = `cust-${n}`;
  const o1 = makeOrder(rest, cust, { lat: 12.972, lng: 77.595 });
  const o2 = makeOrder(rest, cust, { lat: 12.974, lng: 77.597 }); // ~300 m away
  const res = acceptFirstOffer(rider, o1);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(res.batch_offer, 'no batch offer in accept result');
  assert.equal(res.batch_offer.order_id, o2.id);
  const acc2 = dispatch.acceptOffer(rider.id, res.batch_offer.offer_id);
  assert.equal(acc2.ok, true, JSON.stringify(acc2));
  assert.equal(store.orders.get(o1.id).assigned_rider_id, rider.id);
  assert.equal(store.orders.get(o2.id).assigned_rider_id, rider.id);
  assert.equal(store.activeAssignments(rider.id), 2);
});

test('batch: if dispatch already offered the second order to the same rider, the batch reuses that offer', () => {
  const rider = makeRider(2, 12.93, 77.6);
  const rest = `rest-${n}`;
  const cust = `cust-${n}`;
  const o1 = makeOrder(rest, cust, { lat: 12.93, lng: 77.6 });
  const o2 = makeOrder(rest, cust, { lat: 12.932, lng: 77.602 }); // ~300 m away
  dispatch.dispatchOne(o2.id); // normal dispatch offers o2 to this rider first
  const existing = dispatch.liveOfferForOrder(o2.id);
  assert.ok(existing, 'no independent offer for second order');
  assert.equal(existing.rider_id, rider.id);
  const res = acceptFirstOffer(rider, o1);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(res.batch_offer, 'no batch offer in accept result');
  assert.equal(res.batch_offer.order_id, o2.id);
  assert.equal(res.batch_offer.offer_id, existing.offer_id, 'batch should reuse the existing offer');
  const acc2 = dispatch.acceptOffer(rider.id, res.batch_offer.offer_id);
  assert.equal(acc2.ok, true, JSON.stringify(acc2));
  assert.equal(store.orders.get(o2.id).assigned_rider_id, rider.id);
});

test('batch: no batch offer for a different restaurant', () => {
  const rider = makeRider(2, 12.99, 77.62);
  const o1 = makeOrder(`rest-a-${n}`, `cust-${n}`, { lat: 12.99, lng: 77.62 });
  makeOrder(`rest-b-${n}`, `cust-${n}`, { lat: 12.992, lng: 77.622 });
  const res = acceptFirstOffer(rider, o1);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.batch_offer, null);
});

test('batch: no batch offer when the second delivery is over 1.5 km away', () => {
  const rider = makeRider(2, 13.01, 77.58);
  const rest = `rest-${n}`;
  const o1 = makeOrder(rest, `cust-${n}`, { lat: 13.01, lng: 77.58 });
  makeOrder(rest, `cust-${n}`, { lat: 13.04, lng: 77.61 }); // ~4 km away
  const res = acceptFirstOffer(rider, o1);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.batch_offer, null);
});

test('batch: no batch offer when the rider is at capacity (capacity 1)', () => {
  const rider = makeRider(1, 12.95, 77.57);
  const rest = `rest-${n}`;
  const o1 = makeOrder(rest, `cust-${n}`, { lat: 12.95, lng: 77.57 });
  makeOrder(rest, `cust-${n}`, { lat: 12.952, lng: 77.572 });
  const res = acceptFirstOffer(rider, o1);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.batch_offer, null);
});
