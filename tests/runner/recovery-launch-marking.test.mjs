/** Guards OW-098 D25 at automatic recovery's child reservation boundary. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ATTEMPT_OWNER_FILE } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE } from '../../src/home/lib/meta/run-registration-record.mjs';
import { CONFIG_PATH } from '../../src/home/lib/run-config.mjs';
import { attemptGateAddress } from '../../src/home/lib/runner/attempt-gate.mjs';
import { reserveRecoveryChild } from '../../src/home/lib/runner/recovery-launch.mjs';
import { newRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { settlementCapability } from '../../src/home/lib/runner/settlement-capability.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { finishWorkerPass } from '../../src/home/lib/runner/worker-terminal.mjs';
import { directories, json, parentRun, patch, PROFILE, put, unchanged } from './recovery-fixtures.mjs';

function fixture(t, root, config, frozenMarking) {
  const options = parentRun(root);
  put(options.parentDir, 'env.json', { hooks: true, plugins: false, settlementMarking: frozenMarking });
  patch(options.parentDir, 'worker.json', { profile: { ...PROFILE, model_source: 'config' } });
  const file = path.join(root, 'config.json');
  if (typeof config === 'string') fs.writeFileSync(file, config, 'utf8');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === CONFIG_PATH && config instanceof Error) throw config;
    return read(name === CONFIG_PATH ? file : name, ...args);
  });
  return options;
}

function markingSupported(t, root) {
  if (attemptGateAddress(root, newRunId()) === null) {
    t.skip(`The attempt gate has no address on ${process.platform}`);
    return false;
  }
  const capability = settlementCapability({ runDir: root, platform: process.platform });
  if (!capability.supported) t.skip(`The test volume cannot mark attempts (${capability.reason})`);
  return capability.supported;
}

function assertUnmarked(childDir) {
  assert.equal(fs.existsSync(path.join(childDir, RUN_REGISTRATION_FILE)), false);
  assert.equal(fs.existsSync(path.join(childDir, ATTEMPT_OWNER_FILE)), false);
  assert.equal(Object.hasOwn(json(childDir, 'status.json'), 'settlement_generation'), false);
}

for (const [label, profile] of [
  ['pinned', { ...PROFILE, model_source: 'config' }],
  ['unpinned', { ...PROFILE, model: '', model_source: 'codex default' }],
]) {
  test(`D25 marks a legacy parent's recovery child with its frozen ${label} profile`, (t) =>
    withTempTree('recovery-marking-', async (root) => {
      if (!markingSupported(t, root)) return;
      const options = fixture(t, root,
        '{"settlementMarking":true,"models":{"advisor":{"model":"current-home-model"}}}', false);
      const { parentDir } = options;
      patch(parentDir, 'worker.json', { profile });
      assertUnmarked(parentDir);

      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === path.join(parentDir, 'status.json')) {
          // A12/A15: publication makes the recovery pointer observable immediately.
          const { recovery } = json(path.dirname(from), path.basename(from));
          const child = path.join(root, recovery.child);
          for (const name of [RUN_REGISTRATION_FILE, ATTEMPT_OWNER_FILE, RUN_ID_FILE, 'env.json', 'worker.json']) {
            assert.ok(fs.existsSync(path.join(child, name)), name);
          }
        }
        return rename(from, to);
      });

      const { reserved, reason, childDir, childRunId } = await reserveRecoveryChild(options);
      assert.equal(reserved, true, reason);
      const order = json(childDir, 'worker.json');
      const registration = json(childDir, RUN_REGISTRATION_FILE);
      const { generation, owner, runId, handoff } = json(childDir, ATTEMPT_OWNER_FILE);
      assert.deepEqual(order.profile, profile);
      assert.equal(registration.requestedModel, order.profile.model || null);
      assert.equal(registration.requestedModelSource, order.profile.model_source);
      assert.equal(registration.orderId, order.order_id);
      assert.equal(registration.phase, order.phase);
      assert.equal(registration.agent, order.agent);
      if (profile.model) assert.equal(order.args[order.args.indexOf('-m') + 1], profile.model);
      else assert.equal(order.args.includes('-m'), false);
      assert.equal(generation, 1);
      assert.equal(handoff, null);
      assert.deepEqual(owner, { role: 'launcher', pid: process.pid, processStartedAt: performance.timeOrigin });
      assert.equal(json(childDir, 'status.json').settlement_generation, 1);
      assert.deepEqual(fs.readFileSync(path.join(childDir, 'env.json')), fs.readFileSync(path.join(parentDir, 'env.json')));
      assert.equal(runId, childRunId);
      assert.equal(registration.runId, childRunId);
      assert.equal(json(childDir, RUN_ID_FILE).runId, childRunId);
      const { recovery } = json(parentDir, 'status.json');
      assert.equal(recovery.child, path.basename(childDir));
      assert.equal(recovery.child_run_id, childRunId);
    }));
}

for (const [label, config] of [['false', '{"settlementMarking":false}'], ['absent', '{}']]) {
  test(`D25 leaves the recovery child unmarked when the current switch is ${label}`, (t) =>
    withTempTree('recovery-marking-off-', async (root) => {
      const options = fixture(t, root, config, true);
      const { reserved, reason, childDir } = await reserveRecoveryChild(options);
      assert.equal(reserved, true, reason);
      assertUnmarked(childDir);
      assert.equal(json(childDir, 'env.json').settlementMarking, true);
    }));
}

for (const [label, config, diagnostic] of [
  ['invalid switch', '{"settlementMarking":"true"}', /settlementMarking.*must be true or false/],
  ['malformed config', '{"settlementMarking":', /cannot be parsed as JSON/],
  ['unreadable config', Object.assign(new Error('fixture access denied'), { code: 'EACCES' }), /cannot be read \(EACCES\)/],
]) {
  test(`D25 refuses recovery before reservation (${label})`, (t) =>
    withTempTree('recovery-marking-invalid-', async (root) => {
      const options = fixture(t, root, config, true);
      const before = fs.readFileSync(path.join(options.parentDir, 'status.json'));
      const reservation = await reserveRecoveryChild(options);
      assert.equal(reservation.reserved, false);
      assert.equal(reservation.reason, 'config-invalid');
      assert.match(reservation.details.message, diagnostic);
      unchanged(root, options, ['parent'], before);
    }));
}

test('worker terminal records the config refusal from the async reservation', (t) =>
  withTempTree('recovery-marking-worker-', async (root) => {
    const options = fixture(t, root, '{"settlementMarking":', true);
    const { parentDir: runDir, meta, readSession } = options;
    const cfg = json(runDir, 'worker.json');
    const closeWorkerAttempt = t.mock.fn();
    const result = await finishWorkerPass({
      runDir, cfg, run: { exit: 1 }, allowRecovery: true, writeReport() {},
    }, {
      collect: () => ({ meta, reply: 'FAIL' }),
      reserveRecoveryChild: (input) => reserveRecoveryChild({ ...input, readSession }),
      closeWorkerAttempt,
      commitRunRecord() {},
    });

    assert.equal(result.child, null);
    const status = json(runDir, 'status.json');
    assert.equal(status.recovery_refused.reason, 'config-invalid');
    assert.equal(Object.hasOwn(status, 'recovery'), false);
    assert.deepEqual(directories(root), ['parent']);
    assert.equal(closeWorkerAttempt.mock.callCount(), 1);
    assert.deepEqual(closeWorkerAttempt.mock.calls[0].arguments[1].observations.recoveryDecision,
      { disposition: 'refused', childRunId: null, reason: 'config-invalid' });
  }));

test('D23 falls back to unmarked recovery on a volume that rejects marking', (t) =>
  withTempTree('recovery-marking-fallback-', async (root) => {
    if (!markingSupported(t, root)) return;
    const options = fixture(t, root, '{"settlementMarking":true}', false);
    const link = fs.linkSync;
    const probe = t.mock.method(fs, 'linkSync', (from, to) => {
      if (path.basename(from).startsWith('.settlement-probe-')) {
        throw Object.assign(new Error('fixture volume rejects hard links'), { code: 'EPERM' });
      }
      return link(from, to);
    });
    const { reserved, reason, childDir, childRunId } = await reserveRecoveryChild(options);
    assert.deepEqual(probe.mock.calls.map(({ arguments: [from, to] }) =>
      path.basename(from).startsWith('.settlement-probe-') ? 'settlement probe' : path.basename(to)),
    ['settlement probe', 'delivery-origin.json']);
    assert.equal(reserved, true, reason);
    assertUnmarked(childDir);
    assert.equal(json(options.parentDir, 'status.json').recovery.child_run_id, childRunId);
  }));

test('a marked registrar failure leaves the protected prefix and no parent pointer', (t) =>
  withTempTree('recovery-marking-failure-', async (root) => {
    if (!markingSupported(t, root)) return;
    const options = fixture(t, root, '{"settlementMarking":true}', false);
    const before = fs.readFileSync(path.join(options.parentDir, 'status.json'));
    const failure = Object.assign(new Error('injected initial owner publication failure'), { code: 'EIO' });
    const rename = fs.renameSync;
    let childDir;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === ATTEMPT_OWNER_FILE) {
        childDir = path.dirname(to);
        throw failure;
      }
      return rename(from, to);
    });

    await assert.rejects(() => reserveRecoveryChild(options), (error) => error === failure);
    assert.equal(json(childDir, 'status.json').settlement_generation, 1);
    assert.deepEqual(fs.readdirSync(childDir).sort(), [RUN_REGISTRATION_FILE, 'status.json'].sort());
    unchanged(root, options, [path.basename(childDir), 'parent'].sort(), before);
  }));
