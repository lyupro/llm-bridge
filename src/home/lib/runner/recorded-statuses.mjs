/**
 * Owns the recorded run statuses and enforces exhaustive dispatch because duplicated lists let a
 * new status silently inherit the FAIL reply (OW-075 A5) and left CAPACITY out of the hook (OW-074).
 */
import { EXIT } from './exit-codes.mjs';

const statuses = Object.freeze({
  OK: Object.freeze({ name: 'OK', exitCode: EXIT.OK, stopBlocker: null }),
  FAIL: Object.freeze({ name: 'FAIL', exitCode: EXIT.FAIL, stopBlocker: null }),
  LIMIT: Object.freeze({ name: 'LIMIT', exitCode: EXIT.LIMIT, stopBlocker: 'limit' }),
  UNAVAILABLE: Object.freeze({ name: 'UNAVAILABLE', exitCode: EXIT.UNAVAILABLE, stopBlocker: 'unavailable' }),
  CAPACITY: Object.freeze({ name: 'CAPACITY', exitCode: EXIT.CAPACITY, stopBlocker: 'capacity' }),
});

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
