import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { collectStartup, finishStartup, startupMark } from '../../src/home/lib/runner/startup-record.mjs';
import { startStartupDeadline } from '../../src/home/lib/runner/startup-timing.mjs';
import { reserveRecoveryChild } from '../../src/home/lib/runner/recovery-launch.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { json, parentRun, patch } from './recovery-fixtures.mjs';
import { assertStarted, fixture, launch, WINDOWS } from './sandbox-setup-launch-fixture.mjs';

const setup = {
  started: 100.2, acquired: 300.8, released: 450.8, limitMs: 90_000,
  acquiredAt: '2026-12-24T16:49:29.000Z', key: 'abcdef1234567890'.repeat(4),
};
const lockFields = {
  setup_lock_wait_ms: 201,
  setup_lock_limit_ms: 90_000,
  setup_lock_acquired_at: setup.acquiredAt,
  setup_key: 'abcdef123456',
};
const check = { started: 320.7, checked: 350.9 };

for (const [name, marks, expected, finalFields] of [
  ['live check', { setup, check }, { ...lockFields, live_check_ms: 30 }, { setup_lock_hold_ms: 150 }],
  ['reused check', { setup }, lockFields, { setup_lock_hold_ms: 150 }],
  ['live check without a setup lock', { check }, { live_check_ms: 30 }, {}],
]) {
  test(`startup timing shape for a ${name}`, () => {
    let now = 15.5;
    const deadline = startStartupDeadline({ inheritedMs: 110_000, clock: () => now });
    now += 370.1;
    const registration = collectStartup({
      deadline, remaining: deadline.remaining(), ...marks,
      claim: { started: 2, acquired: 51.6 },
      availability: { started: 55, checked: 94.2 },
    });
    assert.deepEqual(registration, {
      deadline_ms: 110_000, order_claim_wait_ms: 50, availability_check_ms: 39,
      remaining_at_admission_ms: 109_630, ...expected,
    });
    now += 205.5;
    const completed = finishStartup(registration, deadline, marks.setup);
    assert.deepEqual(completed, { ...registration, ...finalFields, total_ms: 576 });
    for (const [key, value] of Object.entries(completed)) {
      if (key.endsWith('_ms')) assert.ok(Number.isInteger(value) && value >= 0, `${key}=${value}`);
    }
  });
}

test('a failed clock read and invalid marks leave the affected fields out', () => {
  const unavailable = () => { throw new Error('test clock unavailable'); };
  const registration = collectStartup({
    deadline: { budgetMs: 115_000 }, remaining: Infinity,
    availability: { started: startupMark(unavailable), checked: 3 },
    check: { started: 5, checked: 4 },
    setup: { ...setup, key: '/private/path', acquiredAt: 'unknown', limitMs: NaN },
  });
  assert.deepEqual(registration, { deadline_ms: 115_000, setup_lock_wait_ms: 201 });
  assert.deepEqual(finishStartup(registration, { elapsed: unavailable }), registration);
});

function observeReuse(tree, collectorThrows) {
  // Inspect the fixture's actual atomic publications without changing its launcher or setup record.
  const preload = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
delete process.env.NODE_OPTIONS;
const collectorThrows = ${collectorThrows};
if (collectorThrows) registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (specifier !== './startup-record.mjs' || !context.parentURL?.endsWith('/launcher.mjs')) return resolved;
    const throwing = 'export { startupMark } from ' + JSON.stringify(resolved.url) + ';' +
      'export const collectStartup = () => { throw Error("collector failed"); };' +
      'export const finishStartup = collectStartup;';
    return { url: 'data:text/javascript,' + encodeURIComponent(throwing), shortCircuit: true };
  },
});
const record = ${JSON.stringify(tree.record)};
const open = fs.openSync;
const rename = fs.renameSync;
let reads = 0;
let replacements = 0;
const statuses = [];
fs.openSync = (file, ...args) => {
  if (file === record) reads++;
  return open(file, ...args);
};
fs.renameSync = (from, to) => {
  const result = rename(from, to);
  if (to === record) replacements++;
  if (path.basename(to) === 'status.json') statuses.push(JSON.parse(fs.readFileSync(to, 'utf8')));
  return result;
};
process.on('exit', () => {
  assert.equal(reads, 1);
  assert.equal(replacements, 0);
  assert.equal(statuses.length, 2);
  const [registered, handedOff] = statuses;
  assert.equal(Object.hasOwn(registered, 'runner_pid'), false);
  assert.ok(handedOff.runner_pid > 0);
  if (collectorThrows) {
    assert.deepEqual(registered.startup, {});
    assert.deepEqual(handedOff.startup, {});
  } else {
    const { total_ms, setup_lock_hold_ms, ...initial } = handedOff.startup;
    assert.deepEqual(initial, registered.startup);
    assert.ok(total_ms >= setup_lock_hold_ms && setup_lock_hold_ms >= 0);
  }
});
`;
  const source = Buffer.from(preload, 'utf8').toString('base64');
  const env = { ...tree.env, NODE_OPTIONS: `--import=data:text/javascript;base64,${source}` };
  return launch({ ...tree, env }, { claimElapsedMs: 20_000 });
}

test('reuse leaves shared bytes alone and uses only the existing status writes, even when collection throws', WINDOWS, (t) => {
  const tree = fixture(t);
  assertStarted(tree, launch(tree));
  const bytes = fs.readFileSync(tree.record);
  for (const collectorThrows of [false, true]) {
    const next = { ...tree, ...tree.repository(collectorThrows ? 'throwing-collector' : 'counted-reuse') };
    const { status } = assertStarted(next, observeReuse(next, collectorThrows), 'record');
    if (!collectorThrows) {
      assert.ok(status.startup.order_claim_wait_ms >= 20_000);
      assert.ok(status.startup.setup_lock_limit_ms <= 75_000);
    }
    assert.deepEqual(fs.readFileSync(tree.record), bytes);
  }
});

test('automatic recovery leaves startup timings with the launch that measured them', async () => {
  await withTempTree('startup-recovery-', async (root) => {
    const options = parentRun(root);
    const startup = { deadline_ms: 115_000, total_ms: 2314, setup_key: lockFields.setup_key };
    patch(options.parentDir, 'status.json', { startup });
    const result = await reserveRecoveryChild(options);
    assert.equal(result.reserved, true);
    assert.equal(Object.hasOwn(json(result.childDir, 'status.json'), 'startup'), false);
    assert.deepEqual(json(options.parentDir, 'status.json').startup, startup);
  });
});
