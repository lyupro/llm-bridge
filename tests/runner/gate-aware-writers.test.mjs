/** Guards OW-098 D22 terminal writers before the worker passes its held gate. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { prepareVerdict, publishVerdict } from '../../src/home/lib/meta/verdict-publication.mjs';
import { acquireAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { reserveRecoveryChild } from '../../src/home/lib/runner/recovery-launch.mjs';
import { closeWorkerAttempt } from '../../src/home/lib/runner/run-attempt-close.mjs';
import { setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { makeRun } from '../meta/test-fixtures.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { directories, json, parentRun, patch, put, unchanged } from './recovery-fixtures.mjs';

const runId = '12345678-9abc-4def-8abc-123456789abc';
const kernelTests = { skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false };
const registration = {
  version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g5c1',
  agent: 'codex-scout', registeredAt: '2026-12-04T18:29:00.000Z',
  requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const reply = 'FAIL — recorded verdict';
const observations = {
  finishedAt: '2026-12-04T18:35:00.000Z', endCause: 'deadline_stop',
  recoveryDecision: { disposition: 'refused', childRunId: null, reason: 'thread-not-fresh' },
};

function closeFixture(root, name, marked = true) {
  const dir = path.join(root, `2026-12-04_182900.rid1_${name}`);
  fs.mkdirSync(dir);
  publishRunId(dir, runId);
  put(dir, 'meta.json', { status: 'FAIL' });
  put(dir, 'status.json', marked ? { status: 'FAIL', settlement_generation: 1 } : { status: 'FAIL' });
  if (marked) fs.writeFileSync(path.join(dir, RUN_REGISTRATION_FILE), runRegistrationBytes(registration));
  return dir;
}

function recoveryFixture(root) {
  const options = parentRun(root, '2026-10-16_100000.rid1_parent');
  publishRunId(options.parentDir, runId);
  patch(options.parentDir, 'status.json', { slug: 'parent' });
  patch(options.parentDir, 'worker.json', { slug: 'parent' });
  return options;
}

function close(dir, options = {}) {
  setWorkerDir(dir);
  try {
    return closeWorkerAttempt(dir, { reply, observations, ...options });
  } finally {
    setWorkerDir(null);
  }
}

async function withHeldGate(runDir, work) {
  const gate = await acquireAttemptGate({ runDir, runId, role: 'worker' });
  try {
    assert.equal(gate.gated, true);
    work(gate);
  } finally {
    await gate.release?.();
  }
}

function assertBlockedClose(t, dir, gate, reason) {
  const before = fs.readdirSync(dir);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  try {
    assert.deepEqual(close(dir, { gate }), { marker: 'marked', reply: null, settlement: 'blocked' });
    assert.deepEqual(fs.readdirSync(dir), before);
    assert.equal(stderr.mock.callCount(), 1);
    assert.match(stderr.mock.calls[0].arguments[0], reason);
  } finally {
    stderr.mock.restore();
  }
}

test('verdict preparation prefers the supplied stop fields and preserves the disk fallback', async () => {
  const diskStop = { trigger: 'spawn-error' };
  const stop = { trigger: 'exit', tree_stop: { state: 'exited' } };
  const stopFields = { stopped_on_deadline: false, elapsed_ms: 10, stdio_drained: true, stop };
  const options = { measureWriteRefusal: assert.fail };
  const runDir = makeRun({ status: { state: 'running', stop: diskStop }, stderr: '' });
  const prepared = await prepareVerdict(runDir, 'codex-scout', 1, { ...options, stopFields });
  const fallback = await prepareVerdict(runDir, 'codex-scout', 1, options);
  assert.deepEqual(json(runDir, 'status.json'), { state: 'running', stop: diskStop });

  const { meta } = publishVerdict(prepared);
  assert.deepEqual(meta.stop, stop);
  assert.equal(meta.situation.kind, 'process-exit-no-result');
  assert.ok(!meta.continuation_eligibility.grant.blocking_reasons.includes('runner-error'));

  const { meta: fallbackMeta } = publishVerdict(fallback);
  assert.deepEqual(fallbackMeta.stop, diskStop);
  assert.equal(fallbackMeta.situation.kind, 'runner-error');
  assert.ok(fallbackMeta.continuation_eligibility.grant.blocking_reasons.includes('runner-error'));
});

test('a marked close with its held gate records, replies, seals and settles as before', kernelTests, () =>
  withTempTree('gate-aware-close-', async (root) => {
    const dir = closeFixture(root, 'gated');
    const legacy = closeFixture(root, 'ungated');
    const expected = close(legacy);
    assert.deepEqual(expected, { marker: 'marked', reply: { outcome: 'published' }, settlement: 'settled' });
    await withHeldGate(dir, (gate) => {
      assert.deepEqual(close(dir, { gate }), expected);
      for (const file of [SETTLEMENT_CLOSE_FILE, 'reply.txt', SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE]) {
        assert.deepEqual(fs.readFileSync(path.join(dir, file)), fs.readFileSync(path.join(legacy, file)), file);
      }
    });
  }));

test('a gate held for another directory blocks a marked close at the record stage', kernelTests, (t) =>
  withTempTree('gate-aware-close-', async (root) => {
    const dir = closeFixture(root, 'target');
    const other = closeFixture(root, 'other');
    await withHeldGate(other, (gate) => {
      assertBlockedClose(t, dir, gate, /record: Attempt gate refused: gate directory does not match/);
    });
  }));

test('a non-held gate blocks a marked close at the record stage', (t) =>
  withTempTree('gate-aware-close-', (root) => {
    const dir = closeFixture(root, 'target');
    assertBlockedClose(t, dir, { gated: false, runDir: dir, runId },
      /record: Attempt gate refused: a held attempt gate is required/);
  }));

test('an unmarked close ignores the supplied gate and publishes only the reply', () =>
  withTempTree('gate-aware-close-', (root) => {
    const dir = closeFixture(root, 'unmarked', false);
    const before = fs.readdirSync(dir);
    assert.deepEqual(close(dir, { gate: {} }), { marker: 'absent', reply: { outcome: 'published' }, settlement: null });
    assert.equal(fs.readFileSync(path.join(dir, 'reply.txt'), 'utf8'), `${reply}\n`);
    assert.deepEqual(fs.readdirSync(dir), [...before, 'reply.txt'].sort());
  }));

test('recovery with the parent gate reserves a child, copies its environment and links it', kernelTests, () =>
  withTempTree('gate-aware-recovery-', async (root) => {
    const options = recoveryFixture(root);
    await withHeldGate(options.parentDir, async (gate) => {
      const { reserved, reason, childDir, childRunId } = await reserveRecoveryChild({ ...options, gate });
      assert.equal(reserved, true, reason);
      assert.deepEqual(fs.readFileSync(path.join(childDir, 'env.json')),
        fs.readFileSync(path.join(options.parentDir, 'env.json')));
      assert.equal(json(childDir, 'status.json').recovery.parent, path.basename(options.parentDir));
      assert.deepEqual(json(options.parentDir, 'status.json').recovery, {
        child: path.basename(childDir), child_run_id: childRunId,
        reserved_at: options.now().toISOString(), automatic: true,
      });
    });
  }));

test('a gate held for another directory refuses recovery before creating a child or parent link', kernelTests, () =>
  withTempTree('gate-aware-recovery-', async (root) => {
    const options = recoveryFixture(root);
    const other = closeFixture(root, 'other');
    const beforeDirs = directories(root);
    const beforeStatus = fs.readFileSync(path.join(options.parentDir, 'status.json'));
    await withHeldGate(other, async (gate) => {
      assert.deepEqual(await reserveRecoveryChild({ ...options, gate }),
        { reserved: false, reason: 'authority-refused', details: undefined });
      unchanged(root, options, beforeDirs, beforeStatus);
    });
  }));
