/** Freezes Git-read key delivery from the same attempt's preflight (Plan_85 D39). */
const PREFLIGHT_OUTCOMES = ['ok', 'skipped', 'refused'];
const DELIVERY_OUTCOMES = [...PREFLIGHT_OUTCOMES, 'exception', 'unknown'];
const DELIVERY_FIELDS = ['enabled', 'preflight_outcome', 'preflight_home_id'];

const isHomeId = (value) => typeof value === 'string' && value.length > 0;

export function gitReadDeliveryPermission({ delivery, preflight }) {
  const outcome = preflight?.outcome;
  const preflightOutcome = preflight instanceof Error ? 'exception'
    : PREFLIGHT_OUTCOMES.includes(outcome) ? outcome : 'unknown';
  const homeId = preflightOutcome === 'ok' && isHomeId(preflight.homeId) ? preflight.homeId : null;
  return {
    enabled: delivery === true && homeId !== null,
    preflight_outcome: preflightOutcome,
    preflight_home_id: homeId,
  };
}

function malformed(field) {
  return { deliver: false, note: `[runner] malformed git_read.delivery${field}` };
}

export function readGitReadDelivery(order, record) {
  const delivery = order.git_read?.delivery;
  if (delivery == null) return { deliver: false };
  if (typeof delivery !== 'object') return malformed('');
  const prototype = Object.getPrototypeOf(delivery);
  if (prototype !== Object.prototype && prototype !== null) return malformed('');
  if (Reflect.ownKeys(delivery).some((key) => !DELIVERY_FIELDS.includes(key))) return malformed(' (unknown field)');

  const { enabled, preflight_outcome: outcome, preflight_home_id: homeId } = delivery;
  if (typeof enabled !== 'boolean') return malformed('.enabled');
  if (!DELIVERY_OUTCOMES.includes(outcome) || (enabled && outcome !== 'ok')) {
    return malformed('.preflight_outcome');
  }
  const hasPreflightHome = outcome === 'ok' && isHomeId(homeId);
  if (!hasPreflightHome && (enabled || homeId !== null)) {
    return malformed('.preflight_home_id');
  }
  if (!enabled) return { deliver: false };
  if (homeId !== record.homeId) {
    throw new Error(`Git-read delivery home id mismatch: preflight ${JSON.stringify(homeId)}, binding ${JSON.stringify(record.homeId)}`);
  }
  return { deliver: true };
}
