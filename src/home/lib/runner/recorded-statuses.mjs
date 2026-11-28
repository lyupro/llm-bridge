/**
 * Owns the recorded run statuses, with exhaustive dispatch because duplicated lists let a
 * new status silently inherit the FAIL reply (OW-075 A5) and left CAPACITY out of the hook (OW-074),
 * plus explicit grant policies because offered and admitted grants once contradicted the handoff
 * Action after LIMIT and UNAVAILABLE (OW-098 D14).
 */
import { EXIT } from './exit-codes.mjs';

export const GRANT_POLICY = Object.freeze({
  NEXT_PASS: 'next-pass',
  REPAIR: 'repair',
  CAPACITY_RETRY: 'capacity-retry',
  HANDOFF: 'handoff',
});

export function checkStatusDescriptors(descriptors) {
  const policies = Object.values(GRANT_POLICY);
  for (const [name, descriptor] of Object.entries(descriptors)) {
    if (descriptor == null || !Object.hasOwn(descriptor, 'grantPolicy') || !policies.includes(descriptor.grantPolicy)) {
      throw new Error(`invalid grant policy for run status "${name}"`);
    }
  }
  return descriptors;
}

const statuses = Object.freeze({
  OK: Object.freeze({ name: 'OK', exitCode: EXIT.OK, stopBlocker: null, grantPolicy: GRANT_POLICY.NEXT_PASS }),
  FAIL: Object.freeze({ name: 'FAIL', exitCode: EXIT.FAIL, stopBlocker: null, grantPolicy: GRANT_POLICY.REPAIR }),
  LIMIT: Object.freeze({ name: 'LIMIT', exitCode: EXIT.LIMIT, stopBlocker: 'limit', grantPolicy: GRANT_POLICY.HANDOFF }),
  UNAVAILABLE: Object.freeze({
    name: 'UNAVAILABLE',
    exitCode: EXIT.UNAVAILABLE,
    stopBlocker: 'unavailable',
    grantPolicy: GRANT_POLICY.HANDOFF,
  }),
  CAPACITY: Object.freeze({
    name: 'CAPACITY',
    exitCode: EXIT.CAPACITY,
    stopBlocker: 'capacity',
    grantPolicy: GRANT_POLICY.CAPACITY_RETRY,
  }),
});
checkStatusDescriptors(statuses);

export const RECORDED_STATUS_NAMES = Object.freeze(Object.keys(statuses));
export const RECORDED_STATUS = Object.freeze(
  Object.fromEntries(RECORDED_STATUS_NAMES.map((name) => [name, name])),
);
export const CALL_ONLY_EXIT_NAMES = Object.freeze(['USAGE', 'PENDING']);

export function isRecordedStatus(value) {
  return typeof value === 'string' && Object.hasOwn(statuses, value);
}

export function recordedStatus(value) {
  if (!isRecordedStatus(value)) throw new Error(`unknown run status "${String(value)}"`);
  return statuses[value];
}

export function grantPolicyOf(value) {
  return recordedStatus(value).grantPolicy;
}

export function statusDispatch(label, handlers) {
  const table = {};
  for (const name of RECORDED_STATUS_NAMES) {
    if (handlers == null || !Object.hasOwn(handlers, name)) {
      throw new Error(`${label}: missing handler for "${name}"`);
    }
    const handler = handlers[name];
    if (typeof handler !== 'function') {
      throw new Error(`${label}: handler for "${name}" must be a function`);
    }
    table[name] = handler;
  }
  for (const key of Reflect.ownKeys(handlers)) {
    if (!isRecordedStatus(key)) throw new Error(`${label}: extra handler for "${String(key)}"`);
  }
  return Object.freeze({
    get(value) {
      return table[recordedStatus(value).name];
    },
  });
}
