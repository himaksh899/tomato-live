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
