import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { acquireAttemptGate, attemptGateAddress } from '../../src/home/lib/runner/attempt-gate.mjs';
import { initializeAttemptOwner, replaceAttemptOwner } from '../../src/home/lib/runner/attempt-owner.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const otherRunId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const invalidRunId = 'invalid-run-id';
const initial = {
  runId,
  owner: { role: 'launcher', pid: 123, processStartedAt: 1796494800000.125 },
  updatedAt: '2026-12-05T18:20:00.000Z',
};
const firstOwner = { version: 1, generation: 1, handoff: null, ...initial };
const worker = {
  owner: { role: 'worker', pid: 456, processStartedAt: 1796494800123.25 },
  handoff: null,
  updatedAt: '2026-12-05T18:20:01.000Z',
};

function withAttempt(work) {
  return withTempTree('attempt-owner-initialize-', (root) => {
    const runDir = path.join(root, '2026-12-05_182000.rid1_slug');
    fs.mkdirSync(runDir);
    return work(runDir, { gated: true, runDir, runId });
  });
}

test('a real UUID gate initializes the launcher before publication and then permits generation two', (t) =>
  withAttempt(async (runDir) => {
    if (attemptGateAddress(runDir, runId) === null) {
      t.skip('no attempt gate address on this platform');
      return;
    }
    const gate = await acquireAttemptGate({ runDir, runId, role: 'launcher' });
    assert.equal(gate.gated, true);
    try {
      const file = path.join(runDir, ATTEMPT_OWNER_FILE);
      // D22 compares resolved directories so equivalent path spellings preserve gate authority.
      const first = initializeAttemptOwner(`${runDir}${path.sep}.`, gate, initial);
      assert.deepEqual(first, firstOwner);
      assert.ok(Object.isFrozen(first));
      assert.ok(Object.isFrozen(first.owner));
      assert.deepEqual(fs.readdirSync(runDir), [ATTEMPT_OWNER_FILE]);
      assert.deepEqual(fs.readFileSync(file), attemptOwnerBytes(firstOwner));

      publishRunId(runDir, runId);
      const second = replaceAttemptOwner(runDir, gate, worker);
      assert.deepEqual(second, { version: 1, runId, generation: 2, ...worker });
      assert.deepEqual(fs.readFileSync(file), attemptOwnerBytes(second));
    } finally {
      await gate.release();
    }
  }));

for (const [label, changeGate, facts, message] of [
  ['an unheld gate', (gate) => ({ ...gate, gated: false }), initial, /held attempt gate/],
  ['a gate for another directory', (gate) => ({ ...gate, runDir: path.dirname(gate.runDir) }), initial,
    /gate directory/],
  ['a gate for another UUID', (gate) => ({ ...gate, runId: otherRunId }), initial, /gate run ID/],
  ['an invalid matching UUID', (gate) => ({ ...gate, runId: invalidRunId }), { ...initial, runId: invalidRunId },
    /valid unpublished run ID/],
]) {
  test(`initialization refuses ${label} without writing`, () => withAttempt((runDir, gate) => {
    assert.throws(() => initializeAttemptOwner(runDir, changeGate(gate), facts), { code: 'EATTEMPTGATE', message });
    assert.deepEqual(fs.readdirSync(runDir), []);
  }));
}

test('initialization refuses a published UUID without writing', () => withAttempt((runDir, gate) => {
  publishRunId(runDir, runId);
  const file = path.join(runDir, RUN_ID_FILE);
  const before = fs.readFileSync(file);
  assert.throws(() => initializeAttemptOwner(runDir, gate, initial), {
    code: 'EATTEMPTGATE', message: /run-id\.json already exists/,
  });
  assert.deepEqual(fs.readdirSync(runDir), [RUN_ID_FILE]);
  assert.deepEqual(fs.readFileSync(file), before);
}));

for (const [name, code] of [[RUN_ID_FILE, 'EATTEMPTGATE'], [ATTEMPT_OWNER_FILE, 'EATTEMPTOWNER']]) {
  test(`initialization preserves a dangling ${name} entry`, () => withAttempt((runDir, gate) => {
    const file = path.join(runDir, name);
    const target = path.join(runDir, 'missing-target');
    fs.symlinkSync(target, file, process.platform === 'win32' ? 'junction' : 'file');
    assert.throws(() => fs.statSync(file), { code: 'ENOENT' });
    const before = fs.readlinkSync(file);
    assert.throws(() => initializeAttemptOwner(runDir, gate, initial), { code });
    assert.deepEqual(fs.readdirSync(runDir), [name]);
    assert.equal(fs.readlinkSync(file), before);
  }));
}

for (const [label, bytes] of [
  ['valid', attemptOwnerBytes({ ...firstOwner, generation: 2 })],
  ['invalid', Buffer.from('{', 'utf8')],
]) {
  test(`initialization preserves an existing ${label} owner record`, () => withAttempt((runDir, gate) => {
    const file = path.join(runDir, ATTEMPT_OWNER_FILE);
    fs.writeFileSync(file, bytes);
    assert.throws(() => initializeAttemptOwner(runDir, gate, initial), { code: 'EATTEMPTOWNER' });
    assert.deepEqual(fs.readdirSync(runDir), [ATTEMPT_OWNER_FILE]);
    assert.deepEqual(fs.readFileSync(file), bytes);
  }));
}

test('initialization preserves an unreadable owner path', () => withAttempt((runDir, gate) => {
  const file = path.join(runDir, ATTEMPT_OWNER_FILE);
  fs.mkdirSync(file);
  const witness = path.join(file, 'witness');
  fs.writeFileSync(witness, 'preserve', 'utf8');
  assert.throws(() => fs.readFileSync(file), { code: 'EISDIR' });
  assert.throws(() => initializeAttemptOwner(runDir, gate, initial), { code: 'EATTEMPTOWNER' });
  assert.deepEqual(fs.readdirSync(runDir), [ATTEMPT_OWNER_FILE]);
  assert.equal(fs.readFileSync(witness, 'utf8'), 'preserve');
}));

test('initialization refuses a non-launcher owner without writing', () => withAttempt((runDir, gate) => {
  assert.throws(() => initializeAttemptOwner(runDir, gate, { ...initial, owner: worker.owner }), {
    code: 'EATTEMPTOWNER', message: /initial owner must be a launcher/,
  });
  assert.deepEqual(fs.readdirSync(runDir), []);
}));
