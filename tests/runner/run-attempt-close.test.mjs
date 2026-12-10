/** Guards OW-098 D20 worker publication order and failure containment. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runRegistrationBytes, RUN_REGISTRATION_FILE } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE, parseSettlementCloseBytes } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, parseSettlementBytes } from '../../src/home/lib/meta/run-settlement.mjs';
import { PUBLISH_CONFLICT } from '../../src/home/lib/publish-once.mjs';
import { closeWorkerAttempt } from '../../src/home/lib/runner/run-attempt-close.mjs';
import { setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { recordSettlementClose } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { withTempTree } from '../temp-tree.mjs';

const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const registration = {
  version: 1, runId: RUN_ID, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4e7',
  agent: 'codex-scout', registeredAt: '2026-12-04T18:29:00.000Z',
  requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const observations = {
  finishedAt: '2026-12-04T18:35:00.000Z', endCause: 'deadline_stop',
  recoveryDecision: { disposition: 'refused', childRunId: null, reason: 'thread-not-fresh' },
};
const reply = 'FAIL — recorded verdict\r\nTrailing whitespace \n';
const replyBytes = Buffer.from(`${reply}\n`, 'utf8');
const close = (dir) => closeWorkerAttempt(dir, { reply, observations });
const read = (dir, name) => fs.readFileSync(path.join(dir, name));
const write = (dir, name, value) => fs.writeFileSync(path.join(dir, name), value, 'utf8');
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir).map((name) => [name, read(dir, name)]));

function withAttempt(marker, work) {
  return withTempTree('run-attempt-close-', (root) => {
    const dir = path.join(root, '2026-12-04_182900.rid1_fixture');
    fs.mkdirSync(dir);
    publishRunId(dir, RUN_ID);
    write(dir, 'meta.json', '{"status":"FAIL"}');
    write(dir, 'status.json', JSON.stringify(marker === 'absent' ? { status: 'FAIL' }
      : { status: 'FAIL', settlement_generation: 1 }));
    if (marker === 'marked') write(dir, RUN_REGISTRATION_FILE, runRegistrationBytes(registration));
    setWorkerDir(dir);
    try {
      return work(dir);
    } finally {
      setWorkerDir(null);
    }
  });
}

function assertDiagnostic(mock, expected) {
  assert.equal(mock.mock.callCount(), 1);
  const [line] = mock.mock.calls[0].arguments;
  assert.match(line, /^run-codex: settlement close [^\r\n]+\n$/);
  assert.match(line, expected);
}

test('an unmarked attempt publishes only the legacy reply bytes', () => withAttempt('absent', (dir) => {
  const before = snapshot(dir);
  assert.deepEqual(close(dir), { marker: 'absent', reply: { outcome: 'published' }, settlement: null });
  assert.deepEqual(snapshot(dir), { ...before, 'reply.txt': replyBytes });
}));

test('a marked close reads the marker once and publishes in D20 order, then retries byte for byte', (t) =>
  withAttempt('marked', (dir) => {
    const readSpy = t.mock.method(fs, 'readFileSync');
    const linkSpy = t.mock.method(fs, 'linkSync');
    const result = close(dir);
    assert.deepEqual(result, { marker: 'marked', reply: { outcome: 'published' }, settlement: 'settled' });
    assert.ok(Object.isFrozen(result));
    assert.equal(readSpy.mock.calls.filter(({ arguments: [file] }) =>
      file === path.join(dir, RUN_REGISTRATION_FILE)).length, 1);
    assert.deepEqual(linkSpy.mock.calls.map(({ arguments: [, file] }) => path.basename(file)),
      [SETTLEMENT_CLOSE_FILE, 'reply.txt', SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE]);
    assert.deepEqual(read(dir, 'reply.txt'), replyBytes);
    const closeRecord = parseSettlementCloseBytes(read(dir, SETTLEMENT_CLOSE_FILE));
    assert.equal(closeRecord.reply, reply);
    assert.equal(closeRecord.runId, RUN_ID);
    const settlement = parseSettlementBytes(read(dir, SETTLEMENT_FILE));
    for (const [field, value] of Object.entries(observations)) {
      assert.deepEqual(closeRecord[field], value, field);
      assert.deepEqual(settlement[field], value, field);
    }
    assert.deepEqual(read(dir, SETTLEMENT_FILE), read(dir, SETTLEMENT_SEAL_FILE));
    const before = snapshot(dir);
    assert.deepEqual(close(dir), { marker: 'marked', reply: { outcome: 'existing' }, settlement: 'settled' });
    assert.deepEqual(snapshot(dir), before);
  }));

for (const [label, prepare, diagnostic] of [
  ['conflict', () => {}, /marker: conflict/],
  ['invalid', (dir) => write(dir, RUN_REGISTRATION_FILE, '{'), /marker: invalid/],
  ['unknown format', (dir) => write(dir, RUN_REGISTRATION_FILE, '{"version":2}'), /marker: generation null/],
  ['unsupported generation', (dir) => {
    write(dir, 'status.json', '{"status":"FAIL","settlement_generation":2}');
    write(dir, RUN_REGISTRATION_FILE, runRegistrationBytes({ ...registration, settlementGeneration: 2 }));
  }, /marker: generation 2/],
]) {
  test(`marker ${label} publishes the reply and reports one diagnostic`, (t) => withAttempt('conflict', (dir) => {
    prepare(dir);
    const before = snapshot(dir);
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    assert.deepEqual(close(dir), { marker: 'integrity', reply: { outcome: 'published' }, settlement: null });
    assert.deepEqual(snapshot(dir), { ...before, 'reply.txt': replyBytes });
    assertDiagnostic(stderr, diagnostic);
  }));
}

test('an unreadable marker publishes only the reply and reports one diagnostic', (t) => withAttempt('marked', (dir) => {
  const before = snapshot(dir);
  const readFile = fs.readFileSync;
  const readMock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === path.join(dir, RUN_REGISTRATION_FILE)) throw Object.assign(new Error('unreadable'), { code: 'EIO' });
    return readFile(file, ...args);
  });
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  assert.deepEqual(close(dir), { marker: 'integrity', reply: { outcome: 'published' }, settlement: null });
  readMock.mock.restore();
  assert.deepEqual(snapshot(dir), { ...before, 'reply.txt': replyBytes });
  assertDiagnostic(stderr, /marker: unreadable/);
}));

test('a different close record blocks the reply and seal', (t) => withAttempt('marked', (dir) => {
  recordSettlementClose(dir, { ...observations, reply: 'earlier reply' });
  const before = snapshot(dir);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  assert.deepEqual(close(dir), { marker: 'marked', reply: null, settlement: 'blocked' });
  assert.deepEqual(snapshot(dir), before);
  assertDiagnostic(stderr, /record: Publication conflict/);
}));

test('a different reply leaves the new close record and blocks the seal', (t) => withAttempt('marked', (dir) => {
  write(dir, 'reply.txt', 'earlier reply\n');
  const before = snapshot(dir);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  assert.deepEqual(close(dir), { marker: 'marked', reply: { outcome: 'failed', code: PUBLISH_CONFLICT },
    settlement: 'blocked' });
  const closeRecord = read(dir, SETTLEMENT_CLOSE_FILE);
  assert.equal(parseSettlementCloseBytes(closeRecord).reply, reply);
  assert.deepEqual(snapshot(dir), { ...before, [SETTLEMENT_CLOSE_FILE]: closeRecord });
  assertDiagnostic(stderr, /reply: failed \(EPUBLISHCONFLICT\)/);
}));

for (const [file, settlement, diagnostic, published] of [
  [SETTLEMENT_CLOSE_FILE, 'failed', /record: injected write failure/, []],
  ['reply.txt', 'blocked', /reply: failed \(EIO\)/, [SETTLEMENT_CLOSE_FILE]],
  [SETTLEMENT_SEAL_FILE, 'failed', /seal or settle: injected write failure/, [SETTLEMENT_CLOSE_FILE, 'reply.txt']],
  [SETTLEMENT_FILE, 'failed', /seal or settle: injected write failure/,
    [SETTLEMENT_CLOSE_FILE, 'reply.txt', SETTLEMENT_SEAL_FILE]],
]) {
  test(`a write failure at ${file} stops subsequent stages`, (t) => withAttempt('marked', (dir) => {
    const before = snapshot(dir);
    const link = fs.linkSync;
    t.mock.method(fs, 'linkSync', (source, target) => {
      if (target === path.join(dir, file)) throw Object.assign(new Error('injected\nwrite failure'), { code: 'EIO' });
      return link(source, target);
    });
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    assert.equal(close(dir).settlement, settlement);
    assert.deepEqual(snapshot(dir), { ...before, ...Object.fromEntries(published.map((name) => [name, read(dir, name)])) });
    assertDiagnostic(stderr, diagnostic);
  }));
}
