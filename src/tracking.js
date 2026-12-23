'use strict';
// SSE hub: orderId -> Set<res>. Publish is synchronous and in-process.
const subscribers = new Map(); // orderId -> Set of {res, userId}

function subscribe(orderId, res) {
  if (!subscribers.has(orderId)) subscribers.set(orderId, new Set());
  const entry = { res };
  subscribers.get(orderId).add(entry);
  return () => {
    const s = subscribers.get(orderId);
    if (s) { s.delete(entry); if (s.size === 0) subscribers.delete(orderId); }
  };
}

function publish(orderId, event) {
  const s = subscribers.get(orderId);
  if (!s) return;
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const { res } of [...s]) {
    try { res.write(line); } catch (e) { /* closed */ }
  }
}

function publishOrder(order, extra = {}) {
  publish(order.id, {
    type: 'update',
    order_id: order.id,
    status: order.status,
    rider: order.assigned_rider_id ? { id: order.assigned_rider_id } : null,
    eta_seconds: order.eta_seconds != null ? order.eta_seconds : null,
    ...extra,
  });
}

module.exports = { subscribe, publish, publishOrder };
