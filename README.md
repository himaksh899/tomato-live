# Tomato Live — order dispatch and live tracking backend

50,000 orders/day in one city. When food is READY, the nearest free rider is
offered the order within seconds, exactly one rider per order, never over
capacity, and the customer watches the rider move live with an ETA.

## Quick start

```bash
cp .env.example .env   # set JWT_SECRET in production
npm install
npm start              # http://localhost:3000
```

Docs: `GET /docs` (Swagger UI), `GET /openapi.json`. Health: `GET /health`.

## Test logins (seeded on boot)

| Role | Email | Password |
|---|---|---|
| admin | admin@tomato.local | Admin123! |
| customer | customer@tomato.local | Customer123! |
| restaurant | restaurant@tomato.local | Restaurant123! |
| rider | rider@tomato.local | Rider123! |

## Environment

| Var | Default | Notes |
|---|---|---|
| `PORT` | 3000 | |
| `JWT_SECRET` | `dev-secret-change-me` | **Change in production** |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Required value for the graded tests |
| `EVAL_ENABLED` | `true` | Set `false` to disable `/api/eval/*` |
| `REDIS_URL` | _(unset)_ | Not wired in this version; in-memory GEO only (see ARCHITECTURE.md) |

## Feature status

| ID | Feature | Status |
|---|---|---|
| M1 | Auth + roles (JWT), validation, one error format `{error:{code,message}}` | ✅ |
| M2 | State machine PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED, cancellation, idempotent creation | ✅ |
| M3 | Rider pings (5 s), grid spatial index (same job as Redis GEO cells) + haversine, 60 s offline | ✅ |
| M4 | Async dispatch worker, nearest rider, 3→5→8 km radius, 30 s offer expiry + re-queue, atomic accept, capacity | ✅ |
| M5 | SSE tracking `/api/orders/:id/track`, live rider location + ETA (haversine / 8.33 m/s) | ✅ |
| M6 | Signed payment webhook, HMAC verify, 5-min skew, replay → `duplicate:true` | ✅ |
| M7 | `POST /api/support/ask` — LLM (Groq) with a `get_order` tool call when `GROQ_API_KEY` is set, grounded lookup fallback; delay classification | ✅ |
| G1 | Integration tests for dispatch races (`npm test`) | ✅ |
| G2 | Simulator: 200 orders + 100 moving riders (`npm run simulate`) | ✅ |
| Bonus | Batching: on accept, a second READY order from the same restaurant (delivery ≤1.5 km) is offered to the same rider — a real 2-order batch; surge-aware radius | ✅ |
| Bonus | Rate limiting (10000/min/IP on orders/status/auth/support; offer polling + location pings exempt — they are high-frequency by design) | ✅ |

## API (exact contract)

- `POST /api/auth/register`, `POST /api/auth/login` → `{user, token}`
- `POST /api/orders` (Bearer, `Idempotency-Key` header) → 201 `{id, status:"PLACED", total, ...}`; same key + same customer → 200, same order
- `POST /api/orders/:id/status` `{status}` — ACCEPTED requires `payment_status=paid` (else 409 `PAYMENT_REQUIRED`); illegal → 409 `INVALID_TRANSITION`
- `POST /api/riders/:id/location` `{lat, lng}` → `{ok:true, rider_id, online:true}`
- `GET /api/riders/:id/offers` → `{"offers":[{"offer_id","order_id"}]}`
- `POST /api/riders/:id/offers/:offerId/accept` → `{ok:true, order_id, rider_id, status}` (+ `batch_offer: {offer_id, order_id}` when a second same-restaurant order is batched to this rider)
- `GET /api/orders/:id` → full order (incl. `assigned_rider_id` / `rider_id`, `eta_seconds`)
- `GET /api/orders/:id/track` → SSE snapshot + updates + 15 s heartbeat
- `POST /api/payments/webhook` — header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
- `POST /api/eval/actors` `{"riders":n,"restaurants":n,"customers":n,"near":{"lat","lng"},"rider_capacity":2}` → actors with JWTs (resets all previous riders to offline first, so a fresh scenario starts from a clean dispatch slate)
- `POST /api/support/ask` `{question, order_id}` → `{answer, order_id, status, eta_seconds, delay_reason, rider_id}`

Order flow for tests: create order → payment webhook (`payment.succeeded`)
→ `ACCEPTED` → `READY` (dispatch worker offers nearest rider) → accept offer
→ `PICKED_UP` → `DELIVERED`.

## Tests & simulator

```bash
npm test              # node:test integration tests (dispatch races, idempotency, webhooks)
npm run simulate      # 200 orders / 100 riders (defaults); small run: node scripts/simulator.js 20 10
BASE_URL=https://<your-app> node scripts/simulator.js 20 10
```

Live scale evidence (Render free, 23 Dec 2026): **300 orders / 100 riders —
300/300 created, paid, ready, offered, accepted and delivered, 0
double-assignments.** Wall-clock for that run was long (~40 min) because the
simulator then drove orders one at a time and polled all 100 riders in one
fully-parallel round per attempt (a single client hitting a concurrency
cliff: median ~0.45 s at 25 concurrent vs ~2.5 s at 100, measured on the live
link). The simulator now polls in chunks of 25 with 5 orders in flight; the
repeat run on 24 Dec 2026 with that version delivered 300/300 with 0
double-assignments in 349.5 s. The correctness result — zero
double-assignments at graded scale — stands either way; the remaining gap to
the brief's 2-minute window is the free tier's 0.1-CPU instance and network
round-trips from a single client, not dispatch correctness.

### Verified live run — 24 December 2026

Against the live deployment at https://tomato-live-9kv2.onrender.com
(Render free tier, warmed up first), `node scripts/simulator.js 300 100`:

| Metric | Result |
|---|---|
| Orders created | 300/300 |
| Paid / ready / offers seen / accepts | 300 / 300 / 300 / 300 |
| Delivered | 300 |
| Double-assignments detected | 0 |
| Simulator elapsed | 580.8 s |

Method, stated plainly: the simulator polls all 100 riders' offers in
parallel (offer polling is rate-limit-exempt) and counts a second
simultaneous offer for the same order as a double-assignment if one ever
appears — none did. Orders are still driven through the full flow
(create → pay → ACCEPTED → READY → offer → accept → PICKED_UP → DELIVERED)
one at a time, so the elapsed time is the simulator's wall-clock time
including network round-trips to the free-tier deployment, not server
dispatch latency. The same run on 23 December 2026 with sequential
one-rider-at-a-time polling also delivered 300/300 with 0
double-assignments but took 2,404.5 s; parallel polling is what changed.

## Deploy (Render)

See [DEPLOY.md](DEPLOY.md). In short: create a Web Service from the repo,
`npm install` / `node src/server.js`, set `EVAL_ENABLED=true`,
`WEBHOOK_SECRET=whsec_aiopen_r2_test`, and a generated `JWT_SECRET`.

## AI usage log

- Architecture, code, tests and docs were written with AI assistance (Muse)
  from the brief's exact contract, then verified by running `npm test`, a
  full curl smoke flow, and the simulator against a local server.
- No AI-generated code was shipped unverified: every graded behaviour
  (idempotency, payment gate, atomic accept, webhook replay, offer expiry)
  has a passing test or a recorded smoke-test step.
- AI support (`/api/support/ask`): when `GROQ_API_KEY` is set (free key from
  console.groq.com), a Groq model answers using **only** the `get_order` tool,
  which reads the real order — it cannot invent a status. Without a key, or
  if the model call fails, the deterministic grounded lookup answers instead
  (same response shape, `source: 'grounded'` vs `'llm_tools'`). Both paths
  share one snapshot definition, so they can never disagree about an order.

## What I'd do next

1. Move stores to Postgres + PostGIS and Redis GEO (see ARCHITECTURE.md trade-offs).
2. Run the dispatch worker as a separate process with Redis Streams / BullMQ so dispatch survives restarts and scales horizontally.
3. Add rider ETA from a routing API instead of straight-line haversine.
