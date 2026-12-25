'use strict';
// Shared order snapshot for support (M7): the real data the grounded lookup
// and the LLM tool both answer from. One definition, so the two paths can
// never disagree about an order's status, ETA or delay reason.
const store = require('./store');
const { haversineMeters, etaSeconds } = require('./geo');

function buildSnapshot(order) {
  if (!order) return null;
  const rider = order.assigned_rider_id ? store.getRider(order.assigned_rider_id) : null;
  let eta = null;
  let distanceM = null;
  if (rider && rider.lat != null) {
    distanceM = haversineMeters(rider.lat, rider.lng, order.delivery_lat, order.delivery_lng);
    eta = etaSeconds(rider.lat, rider.lng, order.delivery_lat, order.delivery_lng);
  }

  // Delay classification from real data only.
  let delay_reason = 'ON_TIME';
  if (order.payment_status !== 'paid') delay_reason = 'PAYMENT_PENDING';
  else if (order.status === 'READY' && !order.assigned_rider_id) delay_reason = 'NO_RIDER_YET';
  else if (order.status === 'PLACED' || order.status === 'ACCEPTED') delay_reason = 'RESTAURANT_PREP';
  else if (rider && eta != null && eta > 600) delay_reason = 'RIDER_EN_ROUTE_FAR';
  else if (order.status === 'PICKED_UP' && order.picked_up_at &&
    Date.now() - new Date(order.picked_up_at).getTime() > 15 * 60 * 1000) delay_reason = 'RIDER_DELAYED';
  else if (order.status === 'READY' && order.ready_at &&
    Date.now() - new Date(order.ready_at).getTime() > 10 * 60 * 1000 && !order.assigned_rider_id) delay_reason = 'NO_RIDER_YET';

  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    eta_seconds: eta,
    distance_m: distanceM != null ? Math.round(distanceM) : null,
    delay_reason,
    rider_id: order.assigned_rider_id || null,
  };
}

module.exports = { buildSnapshot };
