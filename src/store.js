'use strict';
const crypto = require('crypto');
const { SpatialIndex } = require('./spatial');

// In-memory stores. Single-instance by design (see ARCHITECTURE.md).
// Swap for Redis/Postgres by replacing these Maps behind the same helpers.
// Rider locations live in a grid spatial index (src/spatial.js) — the same
// job as Redis GEO's geohash cells — so nearest-rider queries scan only
// riders near the point instead of every rider.
const users = new Map(); // id -> {id,name,email,passwordHash,role,created_at}
const usersByEmail = new Map(); // email -> id
const orders = new Map(); // id -> order
const riders = new Map(); // rider user id -> {id, capacity, lat, lng, last_seen}
const offers = new Map(); // offer_id -> offer
const processedWebhooks = new Map(); // webhook id -> {order_id, received_at}
const idempotency = new Map(); // `${customerId}:${key}` -> orderId
const orderLocks = new Set(); // order ids currently being dispatched
const declinedByOrder = new Map(); // orderId -> Set<riderId>
const riderIndex = new SpatialIndex(); // riderId -> grid cell (see spatial.js)

// Keep the spatial index in step with a rider's latest ping.
// prevLat/prevLng are the rider's position before this update (null on first ping).
function indexRiderLocation(rider, prevLat, prevLng) {
  riderIndex.update(
    rider.id,
    prevLat != null && prevLng != null ? { lat: prevLat, lng: prevLng } : null,
    rider.lat != null && rider.lng != null ? { lat: rider.lat, lng: rider.lng } : null,
  );
}

// Drop a rider from the index (e.g. eval reset takes them offline).
function removeRiderFromIndex(rider) {
  riderIndex.update(
    rider.id,
    rider.lat != null && rider.lng != null ? { lat: rider.lat, lng: rider.lng } : null,
    null,
  );
}

// Rider ids whose last ping was in cells covering radiusM around (lat, lng).
// A superset of the riders actually inside the radius — callers still check
// the exact distance, so the index narrows the scan without changing answers.
function nearbyRiderIds(lat, lng, radiusM) {
  return riderIndex.nearby(lat, lng, radiusM);
}

function newId() { return crypto.randomUUID(); }
function nowIso() { return new Date().toISOString(); }
function nowMs() { return Date.now(); }

function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email, role: u.role };
}

function createUser({ name, email, passwordHash, role }) {
  const id = newId();
  const u = { id, name, email, passwordHash, role, created_at: nowIso() };
  users.set(id, u);
  usersByEmail.set(email.toLowerCase(), id);
  if (role === 'rider') {
    riders.set(id, { id, capacity: 2, lat: null, lng: null, last_seen: null });
  }
  return u;
}

function getRider(id) { return riders.get(id) || null; }

function isOnline(rider) {
  return !!(rider && rider.lat != null && rider.lng != null && rider.last_seen &&
    (Date.now() - rider.last_seen) < 60 * 1000);
}

// Active assignments = orders assigned to rider in READY or PICKED_UP.
function activeAssignments(riderId) {
  let n = 0;
  for (const o of orders.values()) {
    if (o.assigned_rider_id === riderId && (o.status === 'READY' || o.status === 'PICKED_UP')) n++;
  }
  return n;
}

function orderPublic(o) {
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    payment_status: o.payment_status,
    restaurant_id: o.restaurant_id,
    customer_id: o.customer_id,
    items: o.items,
    address: o.address || null,
    delivery_lat: o.delivery_lat,
    delivery_lng: o.delivery_lng,
    assigned_rider_id: o.assigned_rider_id || null,
    rider_id: o.assigned_rider_id || null,
    eta_seconds: o.eta_seconds != null ? o.eta_seconds : null,
    created_at: o.created_at,
    updated_at: o.updated_at,
    ready_at: o.ready_at || null,
    picked_up_at: o.picked_up_at || null,
  };
}

module.exports = {
  users, usersByEmail, orders, riders, offers, processedWebhooks,
  idempotency, orderLocks, declinedByOrder,
  newId, nowIso, nowMs, publicUser, createUser, getRider, isOnline,
  activeAssignments, orderPublic,
  indexRiderLocation, removeRiderFromIndex, nearbyRiderIds,
};
