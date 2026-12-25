'use strict';
// Optional LLM layer for /api/support/ask (M7).
// When GROQ_API_KEY is set (free key from console.groq.com), the answer is
// composed by a Groq model that may only call one tool — get_order — which
// reads the real order from the store (supportData.buildSnapshot). The model
// never sees invented data: every fact in the answer comes from a tool
// result. When no key is set, or the LLM call fails or times out, this
// returns null and the caller falls back to the deterministic grounded
// lookup (same response shape, source: 'grounded').
const store = require('./store');
const { buildSnapshot } = require('./supportData');

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const MODEL = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';

let fetchImpl = null; // test seam: setFetchImpl(fn) replaces the HTTP client
function setFetchImpl(fn) { fetchImpl = fn; }
function httpFetch(...args) {
  return (fetchImpl || globalThis.fetch)(...args);
}

const TOOLS = [{
  type: 'function',
  function: {
    name: 'get_order',
    description: 'Get the real current state of one order: status, payment, ETA, delay reason, rider. Use this before answering any question about an order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order id' } },
      required: ['order_id'],
    },
  },
}];

const SYSTEM = 'You are Tomato Live order support. Answer the customer using ONLY the data returned by the get_order tool. If the tool says the order was not found, say so plainly. Never invent a status, ETA, rider or reason. Keep the answer to one or two sentences.';

async function callGroq(messages, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await httpFetch(GROQ_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: MODEL, messages, tools: TOOLS, tool_choice: 'auto' }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const msg = data && data.choices && data.choices[0] && data.choices[0].message;
    return msg || null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Returns the LLM-composed answer string, or null when the LLM path is
// unavailable (no key, bad response, timeout, any error) — caller falls back.
async function askWithLlm({ orderId, question }) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `order_id: ${orderId}\nquestion: ${question}` },
  ];
  const first = await callGroq(messages, apiKey);
  if (!first) return null;
  if (first.tool_calls && first.tool_calls.length > 0) {
    const toolMessages = [];
    for (const tc of first.tool_calls) {
      if (tc.function.name !== 'get_order') continue;
      let args = {};
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch (e) { /* ignore */ }
      const targetId = args.order_id || orderId;
      const snap = buildSnapshot(store.orders.get(targetId));
      toolMessages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(snap ? { found: true, ...snap } : { found: false, order_id: targetId }),
      });
    }
    if (toolMessages.length === 0) return null;
    messages.push(first, ...toolMessages);
    const second = await callGroq(messages, apiKey);
    if (!second || !second.content) return null;
    return String(second.content).trim();
  }
  return first.content ? String(first.content).trim() : null;
}

module.exports = { askWithLlm, setFetchImpl };
