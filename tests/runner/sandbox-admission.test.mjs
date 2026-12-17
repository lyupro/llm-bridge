import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { admitThroughSandboxSetup } from '../../src/home/lib/runner/sandbox-admission.mjs';
import { WINDOWS_SANDBOX } from '../../src/home/lib/runner/sandbox-flags.mjs';
import {
  SANDBOX_PROBE_POLICY_REVISION, sandboxModeKey, sandboxSetupIdentity, sandboxSetupKey,
} from '../../src/home/lib/runner/sandbox-setup-identity.mjs';
import { SANDBOX_SETUP_COOLDOWN_MS } from '../../src/home/lib/runner/sandbox-setup-record.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const supported = { skip: kernelLockStrategy() === null && 'kernel lock unavailable' };
const START = Date.UTC(2026, 11, 16, 12);
const clean = {
  outcome: 'alive',
  attempts: [{ form: 'flagged', status: 0, marker: true, completion: 'closed' }],
  witness: { status: 'observed', exit: 0, completion: 'closed' },
};
const unexpected = () => assert.fail('unexpected callback');

function fixture() {
  const tree = makeTempTree('sandbox-admission-');
  const env = { CODEX_HOME: path.join(tree, 'codex') };
  const root = path.join(tree, 'records');
  const codex = { executable: path.join(tree, 'codex-fixture'), versionLine: 'codex-cli 1.2.3' };
  const identity = sandboxSetupIdentity({ env });
  const setupKey = sandboxSetupKey(identity);
  const file = path.join(root, `${setupKey}.json`);
  let time = START;
  const run = (overrides) => admitThroughSandboxSetup({
    agent: 'codex-build', codex, platform: 'win32', env, root, waitMs: 0, now: () => time,
    check: () => clean, admit: () => 'admitted', ...overrides,
  });
  const record = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { codex, identity, setupKey, root, file, run, record, advance(ms) { time += ms; } };
}

test('check then admission hold the same lock, leave no observation, and probe again on the next launch', supported, async () => {
  const { identity, run, record } = fixture();
  for (const relative of ['.sandbox/setup_marker.json', '.sandbox-secrets/sandbox_users.json']) {
    const file = path.join(identity.codexHome, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}', 'utf8');
  }
  const calls = [];
  const value = { runFolder: 'test-value' };
  const assertLockHeld = async () => {
    assert.equal(record().state, 'pending');
    const blocked = await run({ check: unexpected, admit: unexpected });
    assert.equal(blocked.refusal.action, 'sandbox-setup-deferred');
    assert.match(blocked.refusal.text, /held the sandbox setup lock/);
  };
  const callbacks = {
    async check() {
      calls.push('check');
      await assertLockHeld();
      return clean;
    },
    async admit(result) {
      calls.push('admit');
      assert.equal(result, clean);
      await assertLockHeld();
      return value;
    },
  };
  for (let launch = 0; launch < 2; launch += 1) {
    const admitted = await run(callbacks);
    assert.deepEqual(admitted, { value });
    assert.equal(admitted.value, value);
    assert.equal(record().state, 'ready');
    assert.equal(record().positives, null);
  }
  assert.deepEqual(calls, ['check', 'admit', 'check', 'admit']);
});

test('an admission error reaches the caller unchanged and the next launch checks live', supported, async () => {
  const { run, record } = fixture();
  const failure = new Error('admission refused');
  await assert.rejects(run({ async admit() { throw failure; } }), (error) => error === failure);
  assert.equal(record().state, 'ready');
  assert.equal(record().positives, null);
  const next = await run({ admit(result) { assert.equal(result, clean); return 'next'; } });
  assert.deepEqual(next, { value: 'next' });
});

test('an interrupted probe refuses admission and blocks new checks until the cooldown expires', supported, async () => {
  const { run, record, advance } = fixture();
  const reason = orderDiagnosticMessage('sandbox-probe-reason', { variant: 'timeout', form: 'flagged' });
  const result = await run({
    check: () => ({ outcome: 'inconclusive', reason, attempts: [{ completion: 'timeout' }] }),
    admit: unexpected,
  });
  const retryAt = new Date(START + SANDBOX_SETUP_COOLDOWN_MS).toISOString();
  assert.equal(result.refusal.action, 'sandbox-setup-deferred');
  assert.ok(result.refusal.text.includes(reason));
  assert.ok(result.refusal.text.includes(retryAt));
  const cooldown = record();
  assert.equal(cooldown.state, 'cooldown');
  assert.equal(cooldown.retryAt, retryAt);
  advance(SANDBOX_SETUP_COOLDOWN_MS - 1);
  const deferred = await run({ check: unexpected, admit: unexpected });
  assert.equal(deferred.refusal.action, 'sandbox-setup-deferred');
  assert.match(deferred.refusal.text, /1 second left/);
  assert.deepEqual(record(), cooldown);
  advance(1);
  assert.deepEqual(await run(), { value: 'admitted' });
  assert.equal(record().state, 'ready');
});

test('a completed inconclusive result reaches admission', supported, async () => {
  const { run, record } = fixture();
  const result = {
    outcome: 'inconclusive', reason: 'Codex rejected the flagged sandbox probe arguments.',
    attempts: [{ form: 'flagged', status: 2, completion: 'closed' }],
  };
  assert.deepEqual(await run({
    check: () => result,
    admit(input) { assert.equal(input, result); return null; },
  }), { value: null });
  assert.equal(record().state, 'ready');
  assert.equal(record().positives, null);
});

test('a storage read failure stops check and admission', supported, async (t) => {
  const { file, root, run } = fixture();
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (...args) => {
    if (args[0] === file) throw Object.assign(new Error('record read denied'), { code: 'EACCES' });
    return open(...args);
  });
  const { refusal } = await run({ check: unexpected, admit: unexpected });
  assert.equal(refusal.action, 'sandbox-setup-record');
  assert.match(refusal.text, /record read denied/);
  assert.equal(fs.existsSync(root), false);
});

test('a final record write failure preserves the admitted value and returns a warning', supported, async (t) => {
  const { file, run, record } = fixture();
  const rename = fs.renameSync;
  let writes = 0;
  t.mock.method(fs, 'renameSync', (...args) => {
    if (args[1] === file && ++writes === 2) throw new Error('record finalization denied');
    return rename(...args);
  });
  const result = await run();
  assert.equal(result.value, 'admitted');
  assert.match(result.warning, /record finalization denied/);
  assert.equal(writes, 2);
  assert.equal(record().state, 'pending');
});

test('non-Windows launches skip setup identity, the transaction, and storage', async () => {
  const { root, run } = fixture();
  const calls = [];
  const value = await run({
    platform: 'linux',
    env: { get CODEX_HOME() { unexpected(); } },
    transaction: unexpected,
    async check() { calls.push('check'); return clean; },
    async admit(result) { assert.equal(result, clean); calls.push('admit'); return undefined; },
  });
  assert.deepEqual(value, { value: undefined });
  assert.deepEqual(calls, ['check', 'admit']);
  assert.equal(fs.existsSync(root), false);
});

test('an unsupported transaction falls back to one live check and admission', async () => {
  const { root, run } = fixture();
  const calls = [];
  const value = await run({
    transaction() { calls.push('transaction'); return { state: 'unsupported' }; },
    async check() { calls.push('check'); return clean; },
    async admit(result) { assert.equal(result, clean); calls.push('admit'); return 0; },
  });
  assert.deepEqual(value, { value: 0 });
  assert.deepEqual(calls, ['transaction', 'check', 'admit']);
  assert.equal(fs.existsSync(root), false);
});

test('the setup and mode keys use the chosen role and pinned Codex identity', async () => {
  const { codex, identity, setupKey, root, run } = fixture();
  for (const [agent, sandboxMode] of [['codex-build', 'workspace-write'], ['codex-scout', 'read-only']]) {
    const modeKey = sandboxModeKey({
      executable: codex.executable, version: codex.versionLine, backend: WINDOWS_SANDBOX[1].split('=')[1],
      sandboxMode, policyRevision: SANDBOX_PROBE_POLICY_REVISION,
    });
    const result = await run({
      agent, waitMs: undefined,
      transaction(options) {
        assert.deepEqual(options, { setupKey, modeKey, codexHome: identity.codexHome, root, waitMs: 5000,
          now: options.now });
        assert.equal(options.now(), START);
        return { state: 'unsupported' };
      },
    });
    assert.deepEqual(result, { value: 'admitted' });
  }
});

test('missing pinned identity is a TypeError while an invalid mode key is a storage refusal', async () => {
  const { codex, run } = fixture();
  const neverRun = { check: unexpected, admit: unexpected, transaction: unexpected };
  await assert.rejects(run({ ...neverRun, codex: undefined }), { name: 'TypeError', message: /Codex identity/ });
  const { refusal } = await run({ ...neverRun, codex: { executable: codex.executable } });
  assert.equal(refusal.action, 'sandbox-setup-record');
  assert.match(refusal.text, /version.*required/);
});

test('failure to resolve the account identity is a storage refusal', async (t) => {
  const { run } = fixture();
  t.mock.method(os, 'userInfo', () => { throw new Error('account identity unavailable'); });
  const { refusal } = await run({ check: unexpected, admit: unexpected, transaction: unexpected });
  assert.equal(refusal.action, 'sandbox-setup-record');
  assert.match(refusal.text, /account identity unavailable/);
});

test('both a hit result and record-sourced admission fail without invoking either live callback', async () => {
  const { run } = fixture();
  for (const transaction of [
    () => ({ state: 'hit' }),
    (_options, callbacks) => callbacks.admit({ source: 'record', observation: {} }),
  ]) {
    await assert.rejects(run({ transaction, check: unexpected, admit: unexpected }), /requires a live probe/);
  }
});
