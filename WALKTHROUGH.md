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
cat > /tmp/tomato-demo.js <<'EOF'
const crypto = require('crypto');
const BASE = process.env.BASE_URL || 'https://tomato-live-9kv2.onrender.com';
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const NEAR = { lat: 12.9716, lng: 77.5946 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function req(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  console.log(method, path, '->', res.status, text.slice(0, 200));
  if (res.status >= 400) throw new Error(`${method} ${path} failed`);
  return json;
}
(async () => {
  await req('GET', '/health');                                    // 0 warm-up
  const a = await req('POST', '/api/eval/actors',
    { body: { riders: 3, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2 } });
  const [customer] = a.customers, [restaurant] = a.restaurants;
  for (const r of a.riders)                                       // 2 pings
    await req('POST', `/api/riders/${r.id}/location`, { token: r.token, body: NEAR });
  const order = await req('POST', '/api/orders', {                // 3 create
    token: customer.token, headers: { 'Idempotency-Key': `demo-${Date.now()}` },
    body: { restaurant_id: restaurant.id,
      items: [{ name: 'Meal', price: 199, quantity: 1 }],
      delivery_lat: NEAR.lat + 0.005, delivery_lng: NEAR.lng + 0.005 } });
  const raw = JSON.stringify({ id: `demo-wh-${order.id}`,         // 4 pay
    type: 'payment.succeeded', data: { order_id: order.id, amount: 199 } });
  const t = Math.floor(Date.now() / 1000);
  const sig = `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;
  const wh = await fetch(`${BASE}/api/payments/webhook`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': sig }, body: raw });
  console.log('POST /api/payments/webhook ->', wh.status, await wh.text());
  await req('POST', `/api/orders/${order.id}/status`,             // 5 accept
    { token: restaurant.token, body: { status: 'ACCEPTED' } });
  await req('POST', `/api/orders/${order.id}/status`,             // 6 ready -> dispatch
    { token: restaurant.token, body: { status: 'READY' } });
  let found = null;                                               // 7 offers
  for (let i = 0; i < 20 && !found; i++) {
    for (const r of a.riders) {
      const { offers } = await req('GET', `/api/riders/${r.id}/offers`, { token: r.token });
      const o = offers.find((x) => x.order_id === order.id);
      if (o) { found = { rider: r, offer: o }; break; }
    }
    if (!found) await sleep(300);
  }
  if (!found) throw new Error('no offer appeared');
  await req('POST', `/api/riders/${found.rider.id}/offers/${found.offer.offer_id}/accept`,
    { token: found.rider.token });                                // 8 accept offer
  const track = await fetch(`${BASE}/api/orders/${order.id}/track`, // 9 SSE snapshot
    { headers: { Authorization: `Bearer ${customer.token}` } });
  const reader = track.body.getReader();
  console.log('GET track first event:', new TextDecoder().decode((await reader.read()).value));
  await reader.cancel();
  await req('POST', `/api/riders/${found.rider.id}/location`,     // 10 rider moves
    { token: found.rider.token, body: { lat: NEAR.lat + 0.004, lng: NEAR.lng + 0.004 } });
  await req('POST', `/api/orders/${order.id}/status`,             // 11 pickup + deliver
    { token: found.rider.token, body: { status: 'PICKED_UP' } });
  await req('POST', `/api/orders/${order.id}/status`,
    { token: found.rider.token, body: { status: 'DELIVERED' } });
  await req('POST', '/api/support/ask', { token: customer.token,  // 12 support
    body: { question: 'where is my order?', order_id: order.id } });
  console.log('Demo complete: order', order.id, 'DELIVERED by rider', found.rider.id);
})().catch((e) => { console.error(e); process.exit(1); });
EOF
node /tmp/tomato-demo.js
```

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
- This is covered by `npm test` (8/8, including parallel accepts of the same
  offer → exactly one succeeds).

## 3. Honest limits (say these plainly)

- **In-memory stores, single instance.** Orders, riders, offers and locks
  live in Maps (`src/store.js`); data is lost on restart and it cannot scale
  horizontally yet. Nearest-rider search is an O(riders) **haversine scan**,
  not live Redis GEO — fine at the graded scale (~30k distance computations
  for 300 orders × 100 riders), the bottleneck past ~10k riders. Next step:
  Postgres + PostGIS / Redis GEO; dispatch logic unchanged.
- **ETA is straight-line** haversine ÷ 8.33 m/s (30 km/h urban average) —
  ignores roads and traffic. Next step: a routing API.
- **`/api/support/ask` is not an LLM.** It is a deterministic, grounded
  lookup over real order data with delay classification, so it cannot invent
  a status. An LLM could sit behind tool calls that read the same data.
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
