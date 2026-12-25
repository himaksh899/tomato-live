'use strict';
// HTTP tests for the LLM tool-calling support path (M7).
// The Groq HTTP client is stubbed through supportLlm.setFetchImpl, so no
// real key or network is needed; the app's own HTTP calls keep using the
// real global fetch.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp, seed, startBackground } = require('../src/app');
const { setFetchImpl } = require('../src/supportLlm');

process.env.JWT_SECRET = 'test-secret';
process.env.WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
process.env.EVAL_ENABLED = 'true';
delete process.env.GROQ_API_KEY;

let server;
let base;

async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

before(async () => {
  await seed();
  startBackground();
  const app = createApp();
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  setFetchImpl(null);
  delete process.env.GROQ_API_KEY;
  return new Promise((resolve) => server.close(resolve));
});

async function makePaidOrder() {
  const a = await req('POST', '/api/eval/actors', {
    body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
  });
  const customer = a.json.customers[0];
  const key = `llm-${Date.now()}-${Math.random()}`;
  const res = await fetch(`${base}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': key },
    body: JSON.stringify({ restaurant_id: a.json.restaurants[0].id, items: [{ name: 'Meal', price: 199, quantity: 1 }], delivery_lat: 12.972, delivery_lng: 77.595 }),
  });
  const order = await res.json();
  return { actors: a.json, order };
}

test('no GROQ_API_KEY: support/ask answers from the grounded lookup (source grounded)', async () => {
  const { actors, order } = await makePaidOrder();
  const r = await req('POST', '/api/support/ask', {
    token: actors.customers[0].token,
    body: { question: 'where is my order?', order_id: order.id },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.source, 'grounded');
  assert.equal(r.json.status, 'PLACED');
  assert.match(r.json.answer, /PLACED/);
});

test('with GROQ_API_KEY: the model calls get_order and the tool returns the real order state', async () => {
  process.env.GROQ_API_KEY = 'test-key';
  const seenBodies = [];
  setFetchImpl(async (_url, opts) => {
    const body = JSON.parse(opts.body);
    seenBodies.push(body);
    if (body.messages.length === 2) {
      // First call: model asks for the tool with the real order id.
      const userMsg = body.messages[1].content;
      const orderId = userMsg.match(/[0-9a-f-]{36}/)[0];
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_order', arguments: JSON.stringify({ order_id: orderId }) } }],
          } }],
        }),
      };
    }
    // Second call: model answers from the tool result.
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { role: 'assistant', content: 'Your order is PLACED and the restaurant is preparing it.' } }],
      }),
    };
  });
  const { actors, order } = await makePaidOrder();
  const r = await req('POST', '/api/support/ask', {
    token: actors.customers[0].token,
    body: { question: 'where is my order?', order_id: order.id },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.source, 'llm_tools');
  assert.equal(r.json.answer, 'Your order is PLACED and the restaurant is preparing it.');
  assert.equal(r.json.status, 'PLACED');
  // The tool result handed to the model must carry the REAL order state.
  const toolMsg = seenBodies[1].messages.find((m) => m.role === 'tool');
  assert.ok(toolMsg, 'no tool message in second Groq call');
  const toolData = JSON.parse(toolMsg.content);
  assert.equal(toolData.found, true);
  assert.equal(toolData.order_id, order.id);
  assert.equal(toolData.status, 'PLACED');
  setFetchImpl(null);
  delete process.env.GROQ_API_KEY;
});

test('LLM failure falls back to the grounded lookup', async () => {
  process.env.GROQ_API_KEY = 'test-key';
  setFetchImpl(async () => { throw new Error('network down'); });
  const { actors, order } = await makePaidOrder();
  const r = await req('POST', '/api/support/ask', {
    token: actors.customers[0].token,
    body: { question: 'where is my order?', order_id: order.id },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.source, 'grounded');
  assert.equal(r.json.status, 'PLACED');
  setFetchImpl(null);
  delete process.env.GROQ_API_KEY;
});
