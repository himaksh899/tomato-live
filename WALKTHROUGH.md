# Tomato Live — live demo walkthrough

Live: https://tomato-live-9kv2.onrender.com · Docs: `/docs` · Health: `/health`

## 0. Warm it first (do this before you start talking)

The live link is on Render's free plan, which sleeps when idle. The first
request after a sleep can take over a minute to wake the instance — that is
the free tier waking up, not the app being slow.

```bash
curl -s https://tomato-live-9kv2.onrender.com/health   # expect {"ok":true}
```

Run it once, wait for `{"ok":true}`, then start the demo. Every call after
that is fast.

## 1. One order, end to end

Paste this into a terminal with Node 20+. It drives exactly the calls below,
in order, against the live link (set `BASE_URL=http://localhost:3000` to run
it locally instead):

| # | Call | What to say |
|---|---|---|
| 1 | `POST /api/eval/actors` `{riders:3, restaurants:1, customers:1, near:{lat,lng}, rider_capacity:2}` | Test hook: creates actors with JWTs and takes stale riders offline, so the scenario starts clean. |
| 2 | `POST /api/riders/:id/location` `{lat,lng}` (each rider) | Rider pings; a rider is online for 60 s after the last ping. |
| 3 | `POST /api/orders` (customer token, `Idempotency-Key` header) | Creates a `PLACED` order; replaying the same key returns the same order, no duplicate. |
| 4 | `POST /api/payments/webhook` (`payment.succeeded`, HMAC-signed `X-Signature`) | Signed mock-provider webhook; replay returns `duplicate:true` with no state change. |
| 5 | `POST /api/orders/:id/status` `{status:"ACCEPTED"}` (restaurant token) | Blocked with 409 `PAYMENT_REQUIRED` until paid; illegal jumps get 409 `INVALID_TRANSITION`. |
| 6 | `POST /api/orders/:id/status` `{status:"READY"}` (restaurant token) | Enqueues async dispatch — the worker offers the nearest free rider (radius 3 → 5 → 8 km, 30 s offer expiry, then re-queue to the next rider). |
| 7 | `GET /api/riders/:id/offers` (poll each rider) | Exactly one rider holds the live offer for this order. |
| 8 | `POST /api/riders/:id/offers/:offerId/accept` (that rider's token) | Atomic accept (see §2). Order now has `assigned_rider_id`. |
| 9 | `GET /api/orders/:id/track` (customer token, SSE) | Live tracking stream: snapshot first, then location/ETA updates, 15 s heartbeat. |
| 10 | `POST /api/riders/:id/location` again, closer to the delivery point | The track stream pushes the new rider position and ETA (haversine ÷ 8.33 m/s). |
| 11 | `POST /api/orders/:id/status` `{status:"PICKED_UP"}`, then `{status:"DELIVERED"}` (assigned rider's token) | Only the assigned rider can do this — anyone else gets 403. |
| 12 | `POST /api/support/ask` `{question, order_id}` (customer token) | Grounded answer from real order data (status, ETA, delay reason). Not an LLM — see §3. |

```bash
node scripts/demo.js          # against the live link (the default BASE_URL)
BASE_URL=http://localhost:3000 node scripts/demo.js   # or against a local server
```
The script is the same 12-step flow as the table above, saved as
`scripts/demo.js` so it runs without copy-paste. It exits non-zero on the
first failed step, so a green run means the whole flow works.

## 2. The race point (why an order can never get two riders)

- **One live offer per order.** Dispatch checks for an existing live offer
  (plus a per-order lock) before creating one; the sweeper only re-queues
  after the old offer expires, and the timed-out rider is excluded.
- **Atomic accept.** `acceptOffer()` is fully synchronous — the checks
  (offer pending and unexpired, order still `READY` and unassigned, rider
  online and under capacity) and the reservation happen in one tick with no
  `await` between them, so parallel accepts cannot interleave. Capacity is
  counted at accept time, inside the same block.
- **Late accept loses cleanly.** Accepting after the 30 s expiry returns
  409 `OFFER_EXPIRED`; the order has already been re-offered to the next
  nearest rider.
- This is covered by `npm test` (18/18, including parallel accepts of the same
  offer → exactly one succeeds, the batching cases, and the spatial-index
  property test).

## 3. Honest limits (say these plainly)

- **In-memory stores, single instance.** Orders, riders, offers and locks
  live in Maps (`src/store.js`); data is lost on restart and it cannot scale
  horizontally yet. Nearest-rider search uses a grid spatial index
  (`src/spatial.js`, the same job as Redis GEO's geohash cells) with the
  exact haversine distance still checked per candidate — property-tested to
  never miss a rider inside the radius. Next step for shared state:
  Postgres + PostGIS / Redis GEO; dispatch logic unchanged.
- **ETA is straight-line** haversine ÷ 8.33 m/s (30 km/h urban average) —
  ignores roads and traffic. Next step: a routing API.
- **`/api/support/ask` is an LLM with tool calls when `GROQ_API_KEY` is set**
  (free Groq key): the model may only call `get_order`, which reads the real
  order data, so it cannot invent a status. Without a key, or if the model
  call fails, the deterministic grounded lookup answers instead — same
  response shape, `source: 'grounded'` vs `'llm_tools'`.
- **Batching is real:** on accept, a second READY order from the same
  restaurant (delivery within 1.5 km) is offered to the same rider as a
  2-order batch — covered by `tests/batching.test.js`.
- **Dispatch queue is in-memory** (100 ms worker tick, 1 s sweeper); next
  step is Redis Streams / BullMQ so dispatch survives restarts.

## 4. Verified evidence (24 Dec 2026, live link)

`node scripts/simulator.js 300 100` against the live deployment, warmed up
first: **300/300 orders created, paid, ready, offered, accepted and
delivered; 0 double-assignments; 349.5 s elapsed** with offer polling in
chunks of 25 and 5 orders in flight. That elapsed time is simulator
wall-clock including network and free-tier round-trips from a single client
— it is **not** dispatch latency, and it is still short of the brief's
2-minute window for that reason (free-tier 0.1-CPU instance), not because of
dispatch correctness. The simulator polls every rider, so a second
simultaneous offer for the same order would be counted, not hidden.

### Final verification — 26 Dec 2026 (live link, no restart between scenarios)

- `npm test`: **18/18 pass** (local).
- Live `/health`: **200 in 13.2 s** (free-tier wake; once awake, calls are fast).
- Scenario 1 — `node scripts/demo.js` against the live link: full flow green,
  order DELIVERED.
- Scenario 2 — same live server, no restart: two same-restaurant orders,
  accept returned `batch_offer`, both accepts 200, both orders assigned to
  the same rider. No stale state from scenario 1 blocked scenario 2.
- No `.env` tracked; secret scan of the tree clean.
- Still open: no `GROQ_API_KEY` on Render, so `/api/support/ask` answers via
  the grounded lookup (LLM tool-calling path dormant, not broken). Setting
  the key is optional before submit.

### Submit-day verification — 27 Dec 2026 (live link, no restart between scenarios)

- `npm test`: **18/18 pass** (local, re-run 27 Dec).
- Live `/health`: **200 in 12.4 s** (free-tier wake; once awake, calls are fast).
- Scenario 1 — `node scripts/demo.js` against the live link: full flow green,
  order DELIVERED.
- Scenario 2 — same live server, no restart: two same-restaurant orders,
  accept returned `batch_offer`, both accepts 200, both orders assigned to
  the same rider. No stale state from scenario 1 blocked scenario 2.
- No `.env` tracked; secret scan of the tree clean.
- Still open: no `GROQ_API_KEY` on Render — support answers via the grounded
  lookup (LLM tool-calling path dormant, not broken).
- **Ready to submit** — verification done 27 Dec 2026; submit due today,
  Sun 27 Dec 2026, 11:59 PM IST. Commit days 23–27 Dec, five consecutive days.
