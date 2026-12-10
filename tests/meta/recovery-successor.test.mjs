/** Plan_80 E18: resolve only the recorded automatic successor, without side effects. */
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recoverySuccessor } from '../../src/home/lib/meta/recovery-successor.mjs';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import { RUN_ID_FILE, RUN_ID_VERSION } from '../../src/home/lib/runner/run-id.mjs';
import { makeChainRoot } from './test-fixtures.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const identity = {
  order_id: 'order', agent: 'codex-advisor', slug: 'task', repo: '/repo/task',
  phase: 'advise', task_hash: 'hash', task_hash_scheme: 2, continued_from: 'scope',
};
const parentStatus = () => ({
  ...identity, state: 'finished', recovery: { automatic: true, child: 'child', reserved_at: 'now' },
});
const childStatus = () => ({
  ...identity, state: 'abandoned', resumed_from: 'parent',
  recovery: { automatic: true, attempt: 2, parent: 'parent', reserved_at: 'now' },
});
const zeroMeta = {
  exit: null, session_id: null, events_bytes: 0, stderr_bytes: 0, tokens_reported: false,
};
const markedChild = '2026-01-01_000000.rid1_child';
const recordedId = '12345678-1234-4234-8234-123456789abc';

function pair(parent, child, { childFolder = true, heartbeat = false, childName = 'child' } = {}) {
  const root = makeChainRoot([
    { name: 'parent', status: null },
    ...(childFolder ? [{ name: childName, status: null, meta: zeroMeta }] : []),
  ]);
  for (const [name, status] of [['parent', parent], [childName, child]]) {
    if (status !== undefined && (name === 'parent' || childFolder)) {
      fs.writeFileSync(path.join(root, name, 'status.json'), JSON.stringify(status));
    }
  }
  if (heartbeat) fs.writeFileSync(path.join(root, childName, HEARTBEAT_FILE), '');
  return root;
}

function parentWithId(child, childRunId) {
  const parent = parentStatus();
  return { ...parent, recovery: { ...parent.recovery, child, child_run_id: childRunId } };
}

const expectInvalid = (root, reason) => {
  assert.deepEqual(recoverySuccessor(root, 'parent'), { state: 'invalid', reason });
};

test('none requires a readable parent with no own recovery property and never infers a child', () => {
  const parent = { ...identity, recovery_policy: { automatic: true } };
  const root = pair(parent, childStatus());
  assert.deepEqual(recoverySuccessor(root, 'parent'), { state: 'none' });
});

for (const status of [undefined, null, [], 3, 'status']) {
  test(`parent-status-unreadable for parent status ${JSON.stringify(status)}`, () => {
    expectInvalid(pair(status, childStatus()), 'parent-status-unreadable');
  });
}

test('parent-status-unreadable for malformed JSON before any pointer validation', () => {
  const root = pair(parentStatus(), childStatus());
  fs.writeFileSync(path.join(root, 'parent', 'status.json'), '{');
  expectInvalid(root, 'parent-status-unreadable');
});

test('parent-status-unreadable for a missing parent folder', () => {
  expectInvalid(makeTempTree('recovery-successor-'), 'parent-status-unreadable');
});

for (const pointer of [null, [], true, 'child', {}, { automatic: false, child: 'child' },
  { automatic: 1, child: 'child' }, { automatic: true }, { automatic: true, child: '' },
  { automatic: true, child: 2 }]) {
  test(`pointer-shape for ${JSON.stringify(pointer)}`, () => {
    expectInvalid(pair({ ...parentStatus(), recovery: pointer }, childStatus()), 'pointer-shape');
  });
}

for (const childRunId of ['', 'legacy-v1-' + 'a'.repeat(64), 123]) {
  test(`pointer-shape for child_run_id ${JSON.stringify(childRunId)}`, () => {
    expectInvalid(pair(parentWithId('child', childRunId), childStatus()), 'pointer-shape');
  });
}

for (const child of ['.', '..', 'a/b', 'a\\b', 'parent']) {
  test(`child-name refuses ${JSON.stringify(child)} before checking its folder`, () => {
    const parent = { ...parentStatus(), recovery: { automatic: true, child } };
    expectInvalid(pair(parent, undefined, { childFolder: false }), 'child-name');
  });
}

test('pointer-shape wins over child-name', () => {
  expectInvalid(pair({ ...parentStatus(), recovery: { automatic: false, child: '..' } },
    undefined, { childFolder: false }), 'pointer-shape');
});

test('child-missing for an absent child folder', () => {
  expectInvalid(pair(parentStatus(), undefined, { childFolder: false }), 'child-missing');
});

test('child-missing when the child path is a file', () => {
  const root = pair(parentStatus(), undefined, { childFolder: false });
  fs.writeFileSync(path.join(root, 'child'), 'not a directory');
  expectInvalid(root, 'child-missing');
});

for (const status of [undefined, null, [], 3, 'status']) {
  test(`child-missing for child status ${JSON.stringify(status)}`, () => {
    expectInvalid(pair(parentStatus(), status), 'child-missing');
  });
}

test('child-missing for malformed child JSON before marker validation', () => {
  const root = pair(parentStatus(), childStatus());
  fs.writeFileSync(path.join(root, 'child', 'status.json'), '{');
  expectInvalid(root, 'child-missing');
});

for (const patch of [
  { recovery: null },
  { recovery: { automatic: false, attempt: 2, parent: 'parent' } },
  { recovery: { automatic: true, attempt: 1, parent: 'parent' } },
  { resumed_from: 'other' },
  { resumed_from: 'other', recovery: { automatic: true, attempt: 2, parent: 'other' } },
]) {
  test(`child-marker refuses ${JSON.stringify(patch)}`, () => {
    expectInvalid(pair(parentStatus(), { ...childStatus(), ...patch }), 'child-marker');
  });
}

test('child-marker wins over identity', () => {
  expectInvalid(pair(parentStatus(), { ...childStatus(), resumed_from: 'other', order_id: 'wrong' }),
    'child-marker');
});

for (const key of Object.keys(identity)) {
  test(`identity compares ${key}, including presence on only one side`, () => {
    expectInvalid(pair(parentStatus(), { ...childStatus(), [key]: 'different' }), 'identity');
    const parent = parentStatus();
    const child = childStatus();
    delete child[key];
    expectInvalid(pair(parent, child), 'identity');
    delete parent[key];
    const root = pair(parent, child);
    assert.deepEqual(recoverySuccessor(root, 'parent'), {
      state: 'valid', child: 'child', childDir: path.join(root, 'child'), childRunId: null, started: false,
    });
    child[key] = null;
    expectInvalid(pair(parent, child), 'identity');
  });
}

test('identity wins over a missing child run ID', () => {
  const parent = parentWithId(markedChild, recordedId);
  const child = { ...childStatus(), order_id: 'different' };
  expectInvalid(pair(parent, child, { childName: markedChild }), 'identity');
});

test('a valid automatic child with heartbeat has started', () => {
  const root = pair(parentStatus(), childStatus(), { heartbeat: true });
  assert.deepEqual(recoverySuccessor(root, 'parent'), {
    state: 'valid', child: 'child', childDir: path.join(root, 'child'), childRunId: null, started: true,
  });
});

test('a valid abandoned child without start evidence has not started', () => {
  const root = pair(parentStatus(), childStatus());
  assert.deepEqual(recoverySuccessor(root, 'parent'), {
    state: 'valid', child: 'child', childDir: path.join(root, 'child'), childRunId: null, started: false,
  });
});

function snapshot(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const file = path.join(dir, entry.name);
      return entry.isDirectory() ? [entry.name, snapshot(file)] : [entry.name, fs.readFileSync(file)];
    });
}

test('a legacy pointer to a marked child resolves with a null child run ID', () => {
  const parent = parentStatus();
  parent.recovery.child = markedChild;
  const root = pair(parent, childStatus(), { childName: markedChild });
  assert.deepEqual(recoverySuccessor(root, 'parent'), {
    state: 'valid', child: markedChild, childDir: path.join(root, markedChild), childRunId: null, started: false,
  });
});

test('a pointer with a matching recorded child ID resolves without writing files', () => {
  const root = pair(parentWithId(markedChild, recordedId), childStatus(), { childName: markedChild });
  const childDir = path.join(root, markedChild);
  fs.writeFileSync(path.join(childDir, RUN_ID_FILE),
    JSON.stringify({ version: RUN_ID_VERSION, runId: recordedId }), 'utf8');
  const before = snapshot(root);

  assert.deepEqual(recoverySuccessor(root, 'parent'), {
    state: 'valid', child: markedChild, childDir, childRunId: recordedId, started: false,
  });
  assert.deepEqual(snapshot(root), before);
});

test('child-run-id for a different recorded child ID', () => {
  const otherId = '12345678-1234-4234-8234-123456789abd';
  const root = pair(parentWithId(markedChild, otherId), childStatus(), { childName: markedChild });
  fs.writeFileSync(path.join(root, markedChild, RUN_ID_FILE),
    JSON.stringify({ version: RUN_ID_VERSION, runId: recordedId }), 'utf8');
  expectInvalid(root, 'child-run-id');
});

for (const childName of [markedChild, 'child']) {
  test(`a missing run ID record for ${childName} returns child-run-id without creating files`, () => {
    const root = pair(parentWithId(childName, recordedId), childStatus(), { childName });
    const before = snapshot(root);
    expectInvalid(root, 'child-run-id');
    assert.deepEqual(snapshot(root), before);
  });
}

test('all resolver outcomes preserve folder listings and file bytes', () => {
  for (const root of [
    pair(parentStatus(), childStatus()),
    pair(parentStatus(), childStatus(), { heartbeat: true }),
    pair(identity, childStatus()),
    pair(parentStatus(), undefined, { childFolder: false }),
    makeTempTree('recovery-successor-empty-'),
  ]) {
    const before = snapshot(root);
    recoverySuccessor(root, 'parent');
    assert.deepEqual(snapshot(root), before);
  }
});
