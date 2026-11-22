/** Guards the OW-098 D9 status contract so adding a status requires explicit classification and behavior. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import {
  CALL_ONLY_EXIT_NAMES,
  GRANT_POLICY,
  RECORDED_STATUS,
  RECORDED_STATUS_NAMES,
  checkStatusDescriptors,
  grantPolicyOf,
  isRecordedStatus,
  recordedStatus,
  statusDispatch,
} from '../../src/home/lib/runner/recorded-statuses.mjs';

test('recorded descriptors are frozen and keyed in reply-hook priority order', () => {
  assert.ok(Object.isFrozen(RECORDED_STATUS_NAMES));
  assert.deepEqual(RECORDED_STATUS_NAMES, ['OK', 'FAIL', 'LIMIT', 'UNAVAILABLE', 'CAPACITY']);
  const descriptors = RECORDED_STATUS_NAMES.map((name) => {
    assert.equal(isRecordedStatus(name), true);
    const descriptor = recordedStatus(name);
    assert.ok(Object.isFrozen(descriptor), name);
    return descriptor;
  });
  assert.deepEqual(descriptors, [
    { name: 'OK', exitCode: EXIT.OK, stopBlocker: null, grantPolicy: 'next-pass' },
    { name: 'FAIL', exitCode: EXIT.FAIL, stopBlocker: null, grantPolicy: 'repair' },
    { name: 'LIMIT', exitCode: EXIT.LIMIT, stopBlocker: 'limit', grantPolicy: 'handoff' },
    { name: 'UNAVAILABLE', exitCode: EXIT.UNAVAILABLE, stopBlocker: 'unavailable', grantPolicy: 'handoff' },
    { name: 'CAPACITY', exitCode: EXIT.CAPACITY, stopBlocker: 'capacity', grantPolicy: 'capacity-retry' },
  ]);
});

test('grant policy constants are frozen and define exactly four policies', () => {
  assert.ok(Object.isFrozen(GRANT_POLICY));
  assert.deepEqual(GRANT_POLICY, {
    NEXT_PASS: 'next-pass',
    REPAIR: 'repair',
    CAPACITY_RETRY: 'capacity-retry',
    HANDOFF: 'handoff',
  });
});

test('descriptor validation requires a recognized grant policy for each status', () => {
  const descriptors = Object.fromEntries(RECORDED_STATUS_NAMES.map((name) => [name, recordedStatus(name)]));
  assert.equal(checkStatusDescriptors(descriptors), descriptors);
  for (const descriptor of [{}, { grantPolicy: 'retry' }, { grantPolicy: undefined }, undefined]) {
    assert.throws(() => checkStatusDescriptors({ ...descriptors, NEW_STATUS: descriptor }), {
      message: 'invalid grant policy for run status "NEW_STATUS"',
    });
  }
});

test('grant policy lookup uses the recorded descriptor and rejects unknown statuses', () => {
  for (const name of RECORDED_STATUS_NAMES) {
    assert.equal(grantPolicyOf(name), recordedStatus(name).grantPolicy);
  }
  for (const value of ['PENDING', 'ok', null, '__proto__']) {
    assert.throws(() => grantPolicyOf(value), { message: `unknown run status "${String(value)}"` });
  }
});

test('recorded status constants are frozen and map every recorded name to itself', () => {
  assert.ok(Object.isFrozen(RECORDED_STATUS));
  assert.deepEqual(RECORDED_STATUS, Object.fromEntries(RECORDED_STATUS_NAMES.map((name) => [name, name])));
});

test('recorded statuses and call-only outcomes partition EXIT', () => {
  assert.ok(Object.isFrozen(CALL_ONLY_EXIT_NAMES));
  assert.deepEqual(CALL_ONLY_EXIT_NAMES, ['USAGE', 'PENDING']);
  const entries = [
    ...RECORDED_STATUS_NAMES.map((name) => [name, recordedStatus(name).exitCode]),
    ...CALL_ONLY_EXIT_NAMES.map((name) => [name, EXIT[name]]),
  ];
  assert.equal(new Set(entries.map(([name]) => name)).size, entries.length);
  assert.equal(new Set(entries.map(([, code]) => code)).size, entries.length);
  assert.deepEqual(Object.fromEntries(entries), EXIT);
});

test('membership and descriptor lookup require an exact primitive recorded status', () => {
  for (const value of ['ok', ' OK', 'PENDING', 'toString', '__proto__', null, undefined, new String('OK')]) {
    assert.equal(isRecordedStatus(value), false);
    assert.throws(() => recordedStatus(value), { message: `unknown run status "${String(value)}"` });
  }
});

test('status dispatch requires exactly one own function handler per recorded status', () => {
  const handlers = Object.fromEntries(RECORDED_STATUS_NAMES.map((name) => [name, () => name]));
  const { OK, ...missing } = handlers;
  assert.throws(() => statusDispatch('reply', Object.assign(Object.create({ OK }), missing)), {
    message: 'reply: missing handler for "OK"',
  });
  assert.throws(() => statusDispatch('reply', { ...handlers, PENDING: OK }), {
    message: 'reply: extra handler for "PENDING"',
  });
  assert.throws(() => statusDispatch('reply', { ...handlers, [Symbol('extra')]: OK }), {
    message: 'reply: extra handler for "Symbol(extra)"',
  });
  assert.throws(() => statusDispatch('reply', { ...handlers, FAIL: undefined }), {
    message: 'reply: handler for "FAIL" must be a function',
  });
});

test('a frozen dispatch table keeps its validated handlers and checks each lookup', () => {
  const handlers = Object.fromEntries(RECORDED_STATUS_NAMES.map((name) => [name, () => name]));
  const dispatch = statusDispatch('reply', handlers);
  assert.ok(Object.isFrozen(dispatch));
  for (const name of RECORDED_STATUS_NAMES) {
    assert.equal(dispatch.get(name), handlers[name]);
  }
  const original = handlers.OK;
  handlers.OK = undefined;
  assert.equal(dispatch.get('OK'), original);
  for (const value of ['INVENTED', 'toString', '__proto__', new String('OK')]) {
    assert.throws(() => dispatch.get(value), { message: `unknown run status "${String(value)}"` });
  }
});
