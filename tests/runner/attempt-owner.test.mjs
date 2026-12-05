import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import {
  ATTEMPT_OWNER_FILE, attemptOwnerBytes, readAttemptOwner,
} from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { acquireAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { replaceAttemptOwner } from '../../src/home/lib/runner/attempt-owner.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const otherRunId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const launcher = {
  owner: { role: 'launcher', pid: 123, processStartedAt: 1796494800000.125 },
  handoff: { role: 'worker', token: otherRunId, issuedAt: '2026-12-05T18:20:00.000Z' },
  updatedAt: '2026-12-05T18:20:00.000Z',
};
const worker = {
  owner: { role: 'worker', pid: 456, processStartedAt: 1796494800123.25 },
  handoff: null,
  updatedAt: '2026-12-05T18:20:01.000Z',
};

function withAttempt(work) {
  return withTempTree('attempt-owner-writer-', (root) => {
    const runDir = path.join(root, 'project', '2026-12-05_182000.rid1_slug');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    return work(runDir, { gated: true, runDir, runId }, path.join(runDir, ATTEMPT_OWNER_FILE));
  });
}

test('a missing, unheld or mismatched gate cannot write the owner file', () => withAttempt((runDir, gate, file) => {
  for (const [candidate, reason] of [
    [undefined, /held attempt gate/],
    [{ ...gate, gated: false }, /held attempt gate/],
    [{ ...gate, runDir: path.dirname(runDir) }, /gate directory/],
    [{ ...gate, runId: otherRunId }, /gate run ID/],
  ]) {
    assert.throws(() => replaceAttemptOwner(runDir, candidate, launcher), { code: 'EATTEMPTOWNER', message: reason });
    assert.equal(fs.existsSync(file), false);
  }
}));

test('an attempt without a recorded run ID cannot write an owner file', () => withTempTree('no-recorded-id-', (root) => {
  const runDir = path.join(root, '2026-12-05_182000.rid1_slug');
  fs.mkdirSync(runDir);
  assert.throws(() => replaceAttemptOwner(runDir, { gated: true, runDir, runId }, launcher), {
    code: 'EATTEMPTOWNER', message: /Recorded run ID required/,
  });
  assert.deepEqual(fs.readdirSync(runDir), []);
}));

test('the first write creates generation one and replacement advances to generation two', () =>
  withAttempt((runDir, gate, file) => {
    const first = replaceAttemptOwner(runDir, { ...gate, runDir: `${runDir}${path.sep}.` }, launcher);
    assert.deepEqual(first, { version: 1, runId, generation: 1, ...launcher });
    assert.ok(Object.isFrozen(first));
    assert.deepEqual(fs.readFileSync(file), attemptOwnerBytes(first));

    const second = replaceAttemptOwner(runDir, gate, worker);
    assert.deepEqual(second, { version: 1, runId, generation: 2, ...worker });
    assert.ok(Object.isFrozen(second));
    assert.deepEqual(fs.readFileSync(file), attemptOwnerBytes(second));
    assert.deepEqual(readAttemptOwner(runDir).value, second);
  }));

test('refuses a foreign or invalid record without replacing its bytes', () => withAttempt((runDir, gate, file) => {
  const foreign = { version: 1, runId: otherRunId, generation: 1, ...launcher };
  for (const [bytes, reason] of [
    [attemptOwnerBytes(foreign), /owner record run ID/],
    [Buffer.from('{', 'utf8'), /owner record is invalid/],
  ]) {
    fs.writeFileSync(file, bytes);
    assert.throws(() => replaceAttemptOwner(runDir, gate, worker), { code: 'EATTEMPTOWNER', message: reason });
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
}));

test('refuses an unreadable record path without altering it', () => withAttempt((runDir, gate, file) => {
  fs.mkdirSync(file);
  const witness = path.join(file, 'witness');
  const bytes = Buffer.from('preserve', 'utf8');
  fs.writeFileSync(witness, bytes);
  assert.throws(() => replaceAttemptOwner(runDir, gate, worker), {
    code: 'EATTEMPTOWNER', message: /owner record is unreadable/,
  });
  assert.deepEqual(fs.readdirSync(file), ['witness']);
  assert.deepEqual(fs.readFileSync(witness), bytes);
}));

test('refuses replacement if the generation cannot advance by exactly one', () => withAttempt((runDir, gate, file) => {
  const bytes = attemptOwnerBytes({ version: 1, runId, generation: 2 ** 53, ...launcher });
  fs.writeFileSync(file, bytes);
  assert.throws(() => replaceAttemptOwner(runDir, gate, worker), {
    code: 'EATTEMPTOWNER', message: /generation cannot advance/,
  });
  assert.deepEqual(fs.readFileSync(file), bytes);
}));

test('a real held gate authorizes writing the owner record', {
  skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false,
}, () => withAttempt(async (runDir) => {
  const gate = await acquireAttemptGate({ runDir, runId, role: 'launcher' });
  assert.equal(gate.gated, true);
  try {
    const record = replaceAttemptOwner(runDir, gate, launcher);
    assert.deepEqual(record, { version: 1, runId, generation: 1, ...launcher });
    assert.deepEqual(readAttemptOwner(runDir).value, record);
  } finally {
    await gate.release();
  }
}));
