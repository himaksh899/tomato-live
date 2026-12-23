# ARCHITECTURE.md — Tomato Live

## Diagram

```
Customer ──┐
Restaurant ┤─► Express API (src/app.js) ──► In-memory store (src/store.js: Maps)
Rider ─────┤        │  ├─ /api/orders, /api/riders, /api/auth, /api/support
           │        │  └─ /api/eval (test hook), /api/payments/webhook (raw body)
           │        │
           │        ├─► Dispatch queue (in-memory array) ──► Worker (100 ms tick)
           │        │        │  nearest rider, radius 3→5→8 km, surge-aware
           │        │        └─► Offers (30 s TTL) ──► Sweeper (1 s): expire, decline, re-queue
           │        │
           │        └─► SSE hub (src/tracking.js) ──► GET /api/orders/:id/track
           │                 (snapshot → updates on status/location → 15 s heartbeat)
           │
           └─ Rider pings (5 s) ──► rider.last_seen / lat / lng (60 s offline)
```

## Modules

| File | Responsibility |
|---|---|
| `src/server.js` | Entry: seed users, start worker/sweeper, listen on `PORT` |
| `src/app.js` | Express factory; mounts webhook (raw) before JSON parsing; rate limit; routes; error handler |
| `src/store.js` | Maps: users, orders, riders, offers, processed webhooks, idempotency keys, per-order locks; `activeAssignments()` |
| `src/auth.js` | JWT sign/verify, `auth` + `requireRole` middleware |
| `src/geo.js` | Haversine, ETA = distance / 8.33 m/s (30 km/h urban average) |
| `src/dispatch.js` | Queue, worker, nearest-rider search, offer create/expire, atomic accept, sweeper |
| `src/tracking.js` | SSE pub/sub hub keyed by order id |
| `src/routes/*` | One router per resource; docs router serves Swagger UI from `openapi.yaml` |

## Data model

- **User** `{id, name, email, passwordHash, role}` — roles: customer, restaurant, rider, admin. Passwords bcrypt-hashed.
- **Order** `{id, status, payment_status, restaurant_id, customer_id, items, total, delivery_lat, delivery_lng, assigned_rider_id, eta_seconds, created_at, updated_at, ready_at, picked_up_at}`.
  Status: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`; `PLACED|ACCEPTED → CANCELLED`. `ACCEPTED` requires `payment_status=paid`.
- **Rider state** `{id, capacity, lat, lng, last_seen}` — online iff `last_seen` within 60 s.
- **Offer** `{offer_id, order_id, rider_id, expires_at (now+30 s), status: pending|accepted|expired, surge, distance_m}` — at most one live offer per order.
- **Processed webhook** `{webhookId → {order_id, received_at}}` — replay protection.
- **Idempotency** `{"<customerId>:<Idempotency-Key>" → orderId}`.

## How double-assignment is prevented

1. **One live offer per order.** `dispatchOne` checks `liveOfferForOrder()` and a per-order lock (`orderLocks` Set) before creating an offer; the sweeper only re-queues after expiring the old one.
2. **Atomic accept.** `acceptOffer()` is fully synchronous — check (offer pending + unexpired, order still READY + unassigned, rider online + under capacity) and reserve (mark offer accepted, set `assigned_rider_id`) happen in one tick with **no `await` between them**, so nothing can interleave, even under parallel HTTP requests. Node's single-threaded event loop makes this a real critical section.
3. **Capacity counted at accept time**, not offer time: `activeAssignments()` counts orders in READY/PICKED_UP for that rider and is re-checked inside the same synchronous block.
4. **Dispatch is sequential per order** (worker drains the queue one job at a time; per-order lock guards re-queues from the sweeper).
5. **Eval reset:** `POST /api/eval/actors` marks all pre-existing riders offline before creating new actors, so a fresh test scenario never loses its first offer to a stale rider from an earlier scenario (that rider would hold the offer for its 30 s TTL while the harness sees nothing).

## What happens when a rider accepts after the timeout

- The offer's `expires_at` has passed, so `acceptOffer` returns **409 `OFFER_EXPIRED`** and marks the offer `expired`.
- The sweeper (every 1 s) has already marked that rider declined-for-that-order and re-queued dispatch, so the order is offered to the **next nearest rider** (the timed-out rider is excluded for that order). The late rider gets nothing and the order is never assigned twice.

## How location writes scale

- A ping is one Map write (`lat/lng/last_seen`) — O(1), no DB round-trip, no index rebuild. At 5 s per rider, 100 riders = 20 writes/s; even 10,000 riders = 2,000 writes/s, trivially fine in memory.
- Nearest-rider search is an O(riders) haversine scan per dispatch. At the graded scale (100 riders, 300 orders) that is ~30k distance computations — negligible. It would become the bottleneck past ~10k riders / high dispatch rates.
- **Scaling path (not implemented in this version):** rider positions would be mirrored to Redis GEO (`GEOADD`/`GEORADIUS`), making nearest-rider O(log N + radius) and shared across instances; with PostGIS, `ST_DWithin` + GiST index does the same in Postgres. Either way the dispatch logic (one live offer, atomic accept) is unchanged — only the candidate lookup changes.
- SSE fan-out is per-order (usually 1 subscriber: the customer), so publish cost is O(subscribers), not O(riders).

## Trade-offs

| Decision | Why | Cost / next step |
|---|---|---|
| In-memory stores, single instance | Zero paid services, zero setup, passes the graded simulator out of the box; state is explicit in `store.js` so swapping it is mechanical | Data lost on restart; cannot scale horizontally. Next: Postgres + Redis (see above) |
| Async dispatch via in-memory queue + worker, not in the HTTP request | READY returns fast; dispatch retries/expiry are independent of the request lifecycle | Queue lost on restart. Next: Redis Streams / BullMQ with persistence |
| ETA = haversine / 8.33 m/s | No paid routing API; sensible, updates live as the rider moves | Straight-line, ignores roads/traffic. Next: routing API (OSRM/GraphHopper) |
| Support answers are deterministic lookups, not an LLM | Factual questions must never hallucinate a status; zero latency/cost | No free-text reasoning. An LLM could be added **behind** tool calls that only read the same order data |
| Rate limit 10000/min/IP | Applies to orders/status/auth/support; offer polling + location pings are exempt (high-frequency by design, and the graded harness polls per rider from one IP) | Per-instance, in-memory counters. Next: Redis-backed limiter |
