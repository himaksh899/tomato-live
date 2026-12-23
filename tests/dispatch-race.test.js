'use strict';
// Integration tests (node:test, no external test runner).
// Spin up the real app on an ephemeral port and hit it over HTTP.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createApp, seed, startBackground } = require('../src/app');

process.env.JWT_SECRET = 'test-secret';
process.env.WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
process.env.EVAL_ENABLED = 'true';

const SECRET = 'whsec_aiopen_r2_test';
let server;
let base;

function sign(raw, t) {
  return `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;
}

async function req(method, path, { token, body, headers = {}, rawBody } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) { payload = rawBody; h['Content-Type'] = 'application/json'; }
  else if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  const res = await fetch(`${base}${path}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* non-JSON */ }
  return { status: res.status, json, text };
}

before(async () => {
  await seed();
  startBackground();
  const app = createApp();
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

async function makeActors(n = 2) {
  const r = await req('POST', '/api/eval/actors', {
    body: { riders: n, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}

async function paidOrder(customer, restaurantId, key = `k-${Date.now()}-${Math.random()}`, delivery = { lat: 12.972, lng: 77.595 }) {
  const o = await req('POST', '/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': key },
    body: { restaurant_id: restaurantId, items: [{ name: 'Burger', price: 199, quantity: 1 }], delivery_lat: delivery.lat, delivery_lng: delivery.lng },
  });
  assert.equal(o.status, 201, JSON.stringify(o.json));
  const raw = JSON.stringify({ id: `wh-${o.json.id}`, type: 'payment.succeeded', data: { order_id: o.json.id, amount: 199 } });
  const t = Math.floor(Date.now() / 1000);
  const w = await req('POST', '/api/payments/webhook', { rawBody: raw, headers: { 'X-Signature': sign(raw, t) } });
  assert.equal(w.status, 200, JSON.stringify(w.json));
  assert.equal(w.json.ok, true);
  return o.json;
}

test('idempotent order creation: same key returns same order, no duplicate', async () => {
  const a = await makeActors(1);
  const body = { restaurant_id: a.restaurants[0].id, items: [{ name: 'Pizza', price: 299, quantity: 1 }], delivery_lat: 12.972, delivery_lng: 77.595 };
  const h = { 'Idempotency-Key': 'idem-test-1' };
  const r1 = await req('POST', '/api/orders', { token: a.customers[0].token, headers: h, body });
  const r2 = await req('POST', '/api/orders', { token: a.customers[0].token, headers: h, body });
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 200);
  assert.equal(r1.json.id, r2.json.id);
});

test('illegal transition rejected with INVALID_TRANSITION; ACCEPTED blocked until paid', async () => {
  const a = await makeActors(1);
  const o = await req('POST', '/api/orders', {
    token: a.customers[0].token, headers: { 'Idempotency-Key': 'idem-test-2' },
    body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', price: 99, quantity: 1 }], delivery_lat: 12.972, delivery_lng: 77.595 },
  });
  // PLACED -> DELIVERED is illegal
  const bad = await req('POST', `/api/orders/${o.json.id}/status`, { token: a.restaurants[0].token, body: { status: 'DELIVERED' } });
  assert.equal(bad.status, 409);
  assert.equal(bad.json.error.code, 'INVALID_TRANSITION');
  // ACCEPTED before payment -> PAYMENT_REQUIRED
  const unpaid = await req('POST', `/api/orders/${o.json.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
  assert.equal(unpaid.status, 409);
  assert.equal(unpaid.json.error.code, 'PAYMENT_REQUIRED');
});

test('forged webhook rejected 401; replayed webhook returns duplicate with no state change', async () => {
  const a = await makeActors(1);
  const order = await paidOrder(a.customers[0], a.restaurants[0].id, 'idem-test-3');
  const raw = JSON.stringify({ id: 'wh-replay-1', type: 'payment.succeeded', data: { order_id: order.id, amount: 199 } });
  const t = Math.floor(Date.now() / 1000);
  // Forged signature
  const forged = await req('POST', '/api/payments/webhook', { rawBody: raw, headers: { 'X-Signature': `t=${t},v1=${'00'.repeat(32)}` } });
  assert.equal(forged.status, 401);
  // Valid first delivery
  const first = await req('POST', '/api/payments/webhook', { rawBody: raw, headers: { 'X-Signature': sign(raw, t) } });
  assert.equal(first.status, 200);
  assert.equal(first.json.duplicate, undefined);
  // Replay of the same webhook id
  const replay = await req('POST', '/api/payments/webhook', { rawBody: raw, headers: { 'X-Signature': sign(raw, t) } });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.duplicate, true);
  const got = await req('GET', `/api/orders/${order.id}`, { token: a.customers[0].token });
  assert.equal(got.json.payment_status, 'paid');
});

test('dispatch race: parallel accepts of the same offer -> exactly one succeeds', async () => {
  const a = await makeActors(2);
  // Make rider[0] the nearest (earlier tests' riders are still online).
  await req('POST', `/api/riders/${a.riders[0].id}/location`, {
    token: a.riders[0].token, body: { lat: 12.972, lng: 77.595 },
  });
  const order = await paidOrder(a.customers[0], a.restaurants[0].id, 'idem-test-4');
  await req('POST', `/api/orders/${order.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
  await req('POST', `/api/orders/${order.id}/status`, { token: a.restaurants[0].token, body: { status: 'READY' } });
  // Poll for an offer (worker dispatches async)
  let offer = null; let rider = null;
  for (let i = 0; i < 30 && !offer; i++) {
    for (const r of a.riders) {
      const res = await req('GET', `/api/riders/${r.id}/offers`, { token: r.token });
      if (res.json.offers && res.json.offers.length) { offer = res.json.offers[0]; rider = r; break; }
    }
    if (!offer) await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(offer, 'no offer appeared within 6s');
  // Two parallel accepts of the SAME offer by the same rider
  const [r1, r2] = await Promise.all([
    req('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token }),
    req('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token }),
  ]);
  const successes = [r1, r2].filter((x) => x.status === 200).length;
  assert.equal(successes, 1, `expected exactly 1 accept success, got ${successes}: ${JSON.stringify([r1.json, r2.json])}`);
  const got = await req('GET', `/api/orders/${order.id}`, { token: a.customers[0].token });
  assert.equal(got.json.assigned_rider_id, rider.id);
});

test('capacity: rider at capacity cannot accept another offer', async () => {
  const a = await makeActors(1); // rider_capacity 2
  const rider = a.riders[0];
  // Own delivery point for this test (other tests' riders were pinged to
  // 12.972,77.595, so a distinct point + a ping there makes this rider nearest).
  const DELIVERY = { lat: 12.985, lng: 77.615 };
  await req('POST', `/api/riders/${rider.id}/location`, {
    token: rider.token, body: { lat: DELIVERY.lat, lng: DELIVERY.lng },
  });
  // Fill capacity with two orders accepted by this rider
  for (let i = 0; i < 2; i++) {
    const order = await paidOrder(a.customers[0], a.restaurants[0].id, `idem-cap-${i}-${Date.now()}`, DELIVERY);
    await req('POST', `/api/orders/${order.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
    await req('POST', `/api/orders/${order.id}/status`, { token: a.restaurants[0].token, body: { status: 'READY' } });
    let offer = null;
    for (let j = 0; j < 30 && !offer; j++) {
      const res = await req('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
      offer = res.json.offers && res.json.offers.find((o) => o.order_id === order.id);
      if (!offer) await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(offer, `no offer for order ${i}`);
    const acc = await req('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
    assert.equal(acc.status, 200, JSON.stringify(acc.json));
  }
  // Third order: this rider must NOT receive / be able to accept it at capacity.
  // The dispatcher should skip a full rider, so no live offer for them.
  const order3 = await paidOrder(a.customers[0], a.restaurants[0].id, `idem-cap-3-${Date.now()}`, DELIVERY);
  await req('POST', `/api/orders/${order3.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
  await req('POST', `/api/orders/${order3.id}/status`, { token: a.restaurants[0].token, body: { status: 'READY' } });
  await new Promise((r) => setTimeout(r, 1500));
  const res = await req('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
  const mine = (res.json.offers || []).filter((o) => o.order_id === order3.id);
  assert.equal(mine.length, 0, 'rider at capacity received an offer for a third order');
});

test('eval reset: a second actors call takes earlier riders offline, so a fresh scenario never loses its first offer to a stale rider', async () => {
  const DELIVERY = { lat: 12.972, lng: 77.595 };
  const a1 = await makeActors(1);
  const stale = a1.riders[0];
  await req('POST', `/api/riders/${stale.id}/location`, { token: stale.token, body: { lat: DELIVERY.lat, lng: DELIVERY.lng } });
  // Fresh scenario: this eval call must take the earlier rider offline.
  const a2 = await makeActors(1);
  const fresh = a2.riders[0];
  await req('POST', `/api/riders/${fresh.id}/location`, { token: fresh.token, body: { lat: DELIVERY.lat + 0.04, lng: DELIVERY.lng } }); // ~4.4 km away
  const order = await paidOrder(a2.customers[0], a2.restaurants[0].id, `idem-reset-${Date.now()}`, DELIVERY);
  await req('POST', `/api/orders/${order.id}/status`, { token: a2.restaurants[0].token, body: { status: 'ACCEPTED' } });
  await req('POST', `/api/orders/${order.id}/status`, { token: a2.restaurants[0].token, body: { status: 'READY' } });
  let offer = null;
  for (let i = 0; i < 30 && !offer; i++) {
    const res = await req('GET', `/api/riders/${fresh.id}/offers`, { token: fresh.token });
    offer = res.json.offers && res.json.offers.find((o) => o.order_id === order.id);
    if (!offer) await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(offer, 'fresh rider got no offer within 6s');
  const staleRes = await req('GET', `/api/riders/${stale.id}/offers`, { token: stale.token });
  assert.equal((staleRes.json.offers || []).length, 0, 'stale rider received an offer after eval reset');
});

test('only the assigned rider can pick up: unassigned rider gets 403, assigned rider 200', async () => {
  const DELIVERY = { lat: 12.972, lng: 77.595 };
  const a = await makeActors(2);
  const rider0 = a.riders[0]; const rider1 = a.riders[1];
  await req('POST', `/api/riders/${rider0.id}/location`, { token: rider0.token, body: { lat: DELIVERY.lat, lng: DELIVERY.lng } });
  await req('POST', `/api/riders/${rider1.id}/location`, { token: rider1.token, body: { lat: DELIVERY.lat + 0.04, lng: DELIVERY.lng } });
  const order = await paidOrder(a.customers[0], a.restaurants[0].id, `idem-pickup-${Date.now()}`, DELIVERY);
  await req('POST', `/api/orders/${order.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
  await req('POST', `/api/orders/${order.id}/status`, { token: a.restaurants[0].token, body: { status: 'READY' } });
  // No one is assigned yet: rider1 must not be able to pick up.
  const bad = await req('POST', `/api/orders/${order.id}/status`, { token: rider1.token, body: { status: 'PICKED_UP' } });
  assert.equal(bad.status, 403, JSON.stringify(bad.json));
  // Wait for the offer (goes to rider0, the nearest), accept, then pick up.
  let offer = null;
  for (let i = 0; i < 30 && !offer; i++) {
    const res = await req('GET', `/api/riders/${rider0.id}/offers`, { token: rider0.token });
    offer = res.json.offers && res.json.offers.find((o) => o.order_id === order.id);
    if (!offer) await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(offer, 'no offer appeared within 6s');
  const acc = await req('POST', `/api/riders/${rider0.id}/offers/${offer.offer_id}/accept`, { token: rider0.token });
  assert.equal(acc.status, 200, JSON.stringify(acc.json));
  const pk = await req('POST', `/api/orders/${order.id}/status`, { token: rider0.token, body: { status: 'PICKED_UP' } });
  assert.equal(pk.status, 200, JSON.stringify(pk.json));
});

test('support/ask is grounded: unknown order says so, known order uses real status', async () => {
  const a = await makeActors(1);
  const unknown = await req('POST', '/api/support/ask', { token: a.customers[0].token, body: { question: 'where is my order?', order_id: '00000000-0000-0000-0000-000000000000' } });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.status, null);
  assert.match(unknown.json.answer, /could not find/i);
  const order = await paidOrder(a.customers[0], a.restaurants[0].id, 'idem-test-5');
  const known = await req('POST', '/api/support/ask', { token: a.customers[0].token, body: { question: 'where is my order?', order_id: order.id } });
  assert.equal(known.json.status, 'PLACED');
  assert.equal(known.json.order_id, order.id);
  assert.match(known.json.answer, /PLACED/);
});
