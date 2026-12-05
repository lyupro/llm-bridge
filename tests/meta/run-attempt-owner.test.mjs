import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  ATTEMPT_OWNER_FILE, ATTEMPT_OWNER_ROLES, ATTEMPT_OWNER_VERSION, attemptOwnerBytes, buildAttemptOwnerV1,
  parseAttemptOwnerBytes, readAttemptOwner, validateAttemptOwnerV1,
} from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { withTempTree } from '../temp-tree.mjs';

const timestamp = '2026-12-05T18:20:00.000Z';
const launcher = {
  version: 1,
  runId: 'c0e8ab00-09df-4d97-a9fe-65d9782f9036',
  generation: 1,
  owner: { role: 'launcher', pid: 123, processStartedAt: 1796494800000.125 },
  handoff: { role: 'worker', token: 'da23cedd-6587-4a43-9957-a7fe233ddb09', issuedAt: timestamp },
  updatedAt: timestamp,
};

test('builds frozen copies for each owner role', () => {
  assert.equal(ATTEMPT_OWNER_FILE, 'attempt-owner.json');
  assert.equal(ATTEMPT_OWNER_VERSION, 1);
  assert.deepEqual(ATTEMPT_OWNER_ROLES, ['launcher', 'worker', 'closer']);
  assert.ok(Object.isFrozen(ATTEMPT_OWNER_ROLES));

  assert.equal(validateAttemptOwnerV1(launcher), true);
  const record = buildAttemptOwnerV1(launcher);
  assert.deepEqual(record, launcher);
  assert.notStrictEqual(record, launcher);
  assert.notStrictEqual(record.owner, launcher.owner);
  assert.notStrictEqual(record.handoff, launcher.handoff);
  assert.ok(Object.isFrozen(record));
  assert.ok(Object.isFrozen(record.owner));
  assert.ok(Object.isFrozen(record.handoff));

  for (const role of ['worker', 'closer']) {
    const facts = { ...launcher, generation: 2, owner: { ...launcher.owner, role, pid: 0x7fffffff }, handoff: null };
    assert.deepEqual(buildAttemptOwnerV1(facts), facts);
  }
});

test('requires exactly the record, owner and handoff keys', () => {
  const subjects = [
    [launcher, (value) => value],
    [launcher.owner, (owner) => ({ ...launcher, owner })],
    [launcher.handoff, (handoff) => ({ ...launcher, handoff })],
  ];
  for (const [subject, wrap] of subjects) {
    for (const key of Object.keys(subject)) {
      const { [key]: missing, ...rest } = subject;
      assert.throws(() => validateAttemptOwnerV1(wrap(rest)), TypeError, `missing ${key}`);
    }
    assert.throws(() => validateAttemptOwnerV1(wrap({ ...subject, extra: true })), TypeError);
  }
});

test('rejects invalid record fields and handoffs outside launcher ownership', () => {
  for (const patch of [
    { version: 2 }, { runId: 'legacy-v1-' + 'a'.repeat(64) }, { generation: 0 }, { generation: 1.5 },
    { updatedAt: '2026-02-30T00:00:00.000Z' }, { owner: null }, { handoff: [] },
  ]) {
    assert.throws(() => validateAttemptOwnerV1({ ...launcher, ...patch }), TypeError);
  }
  for (const patch of [
    { role: 'stop' }, { role: 'worker' }, { role: 'closer' }, { pid: 0 }, { pid: 1.5 }, { pid: 0x80000000 },
    { processStartedAt: '1796494800000' }, { processStartedAt: 0 }, { processStartedAt: NaN },
    { processStartedAt: Infinity },
  ]) {
    assert.throws(() => validateAttemptOwnerV1({ ...launcher, owner: { ...launcher.owner, ...patch } }), TypeError);
  }
  for (const patch of [{ token: 'bad-token' }, { role: 'launcher' }, { issuedAt: 'yesterday' }]) {
    assert.throws(() => validateAttemptOwnerV1({ ...launcher, handoff: { ...launcher.handoff, ...patch } }), TypeError);
  }
});

test('round-trips the ordered pretty JSON bytes', () => {
  const reversed = Object.fromEntries(Object.entries(launcher).reverse());
  const bytes = attemptOwnerBytes(reversed);
  assert.deepEqual(bytes, Buffer.from(`${JSON.stringify(launcher, null, 2)}\n`, 'utf8'));
  assert.deepEqual(parseAttemptOwnerBytes(bytes), launcher);
  assert.deepEqual(attemptOwnerBytes(parseAttemptOwnerBytes(bytes)), bytes);
  assert.throws(() => parseAttemptOwnerBytes(Buffer.from([0xff])), SyntaxError);
});

test('reader distinguishes absence, unreadable content, invalid records and exact bytes', () =>
  withTempTree('attempt-owner-reader-', (runDir) => {
    const file = path.join(runDir, ATTEMPT_OWNER_FILE);
    const absent = readAttemptOwner(runDir);
    assert.deepEqual(absent, { kind: 'absent' });
    assert.ok(Object.isFrozen(absent));

    fs.mkdirSync(file);
    const unreadable = readAttemptOwner(runDir);
    assert.deepEqual(unreadable, { kind: 'unreadable' });
    assert.ok(Object.isFrozen(unreadable));
    fs.rmdirSync(file);

    for (const contents of ['{', '{}']) {
      fs.writeFileSync(file, contents, 'utf8');
      const invalid = readAttemptOwner(runDir);
      assert.deepEqual(invalid, { kind: 'invalid' });
      assert.ok(Object.isFrozen(invalid));
    }

    const bytes = Buffer.from(` ${JSON.stringify(launcher)}\r\n`, 'utf8');
    fs.writeFileSync(file, bytes);
    const present = readAttemptOwner(runDir);
    assert.deepEqual(present, { kind: 'present', value: launcher, bytes });
    assert.ok(Object.isFrozen(present));
    assert.ok(Object.isFrozen(present.value));
  }));
