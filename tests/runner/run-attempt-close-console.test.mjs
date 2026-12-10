/** Guards OW-098 7.4f2 launcher ownership and console close order. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runRegistrationBytes, RUN_REGISTRATION_FILE } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE, parseSettlementCloseBytes } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, parseSettlementBytes } from '../../src/home/lib/meta/run-settlement.mjs';
import { closeOwnedConsoleAttempt } from '../../src/home/lib/runner/run-attempt-close.mjs';
import { ownAttempt, releaseAttempt } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { recordSettlementClose } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { withTempTree } from '../temp-tree.mjs';

const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const registration = {
  version: 1, runId: RUN_ID, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4f2',
  agent: 'codex-scout', registeredAt: '2026-12-04T20:00:00.000Z',
  requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const observations = {
  finishedAt: '2026-12-04T20:05:00.000Z', endCause: 'pre_start_refusal',
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};
const reply = 'FAIL — launcher refusal\r\nTrailing whitespace \n';
const close = (dir) => closeOwnedConsoleAttempt(dir, { reply, observations });
const read = (dir, name) => fs.readFileSync(path.join(dir, name));
const write = (dir, name, value) => fs.writeFileSync(path.join(dir, name), value, 'utf8');
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir).map((name) => [name, read(dir, name)]));

function withAttempt(marker, owned, work) {
  return withTempTree('run-attempt-close-console-', (root) => {
    const dir = path.join(root, '2026-12-04_200000.rid1_fixture');
    fs.mkdirSync(dir);
    publishRunId(dir, RUN_ID);
    write(dir, 'meta.json', JSON.stringify({ status: 'FAIL', finished_at: observations.finishedAt }));
    write(dir, 'status.json', JSON.stringify({
      state: 'aborted_pre_start', status: 'FAIL', ...(marker === 'absent' ? {} : { settlement_generation: 1 }),
    }));
    if (marker === 'marked') write(dir, RUN_REGISTRATION_FILE, runRegistrationBytes(registration));
    if (owned) ownAttempt(dir);
    try {
      return work(dir);
    } finally {
      releaseAttempt(dir);
    }
  });
}

function assertPrinted(log, count = 1) {
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), Array.from({ length: count }, () => [reply]));
}

function assertDiagnostic(stderr, expected) {
  assert.equal(stderr.mock.callCount(), 1);
  const [line] = stderr.mock.calls[0].arguments;
  assert.match(line, /^run-codex: settlement close [^\r\n]+\n$/);
  assert.match(line, expected);
}

test('a process without ownership prints the reply without reading the marker', (t) =>
  withAttempt('marked', false, (dir) => {
    const before = snapshot(dir);
    const reads = t.mock.method(fs, 'readFileSync');
    const log = t.mock.method(console, 'log', () => {});
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    assert.deepEqual(close(dir), { marker: 'unowned', reply: 'console', settlement: null });
    assertPrinted(log);
    assert.equal(stderr.mock.callCount(), 0);
    assert.equal(reads.mock.callCount(), 0);
    assert.deepEqual(snapshot(dir), before);
  }));

test('an owned unmarked attempt only prints the reply', (t) => withAttempt('absent', true, (dir) => {
  const before = snapshot(dir);
  const log = t.mock.method(console, 'log', () => {});
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  assert.deepEqual(close(dir), { marker: 'absent', reply: 'console', settlement: null });
  assertPrinted(log);
  assert.equal(stderr.mock.callCount(), 0);
  assert.deepEqual(snapshot(dir), before);
}));

test('an owned marked attempt records a no-file close before printing and seals afterward', (t) =>
  withAttempt('marked', true, (dir) => {
    const listingsAtPrint = [];
    const log = t.mock.method(console, 'log', () => listingsAtPrint.push(fs.readdirSync(dir)));
    const reads = t.mock.method(fs, 'readFileSync');
    const result = close(dir);
    assert.deepEqual(result, { marker: 'marked', reply: 'console', settlement: 'settled' });
    assert.ok(Object.isFrozen(result));
    assertPrinted(log);
    assert.equal(reads.mock.calls.filter(({ arguments: [file] }) =>
      file === path.join(dir, RUN_REGISTRATION_FILE)).length, 1);
    const [atPrint] = listingsAtPrint;
    assert.ok(atPrint.includes(SETTLEMENT_CLOSE_FILE));
    assert.ok(!atPrint.includes(SETTLEMENT_SEAL_FILE));
    assert.ok(!atPrint.includes(SETTLEMENT_FILE));

    const closeRecord = parseSettlementCloseBytes(read(dir, SETTLEMENT_CLOSE_FILE));
    assert.equal(closeRecord.reply, null);
    const settlement = parseSettlementBytes(read(dir, SETTLEMENT_FILE));
    for (const [field, value] of Object.entries(observations)) {
      assert.deepEqual(closeRecord[field], value, field);
      assert.deepEqual(settlement[field], value, field);
    }
    assert.deepEqual(read(dir, SETTLEMENT_SEAL_FILE), read(dir, SETTLEMENT_FILE));
    assert.ok(!fs.existsSync(path.join(dir, 'reply.txt')));

    const before = snapshot(dir);
    assert.deepEqual(close(dir), result);
    assertPrinted(log, 2);
    assert.deepEqual(snapshot(dir), before);
  }));

test('a conflicting marker prints the reply and reports one diagnostic without writing', (t) =>
  withAttempt('conflict', true, (dir) => {
    const before = snapshot(dir);
    const log = t.mock.method(console, 'log', () => {});
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    assert.deepEqual(close(dir), { marker: 'integrity', reply: 'console', settlement: null });
    assertPrinted(log);
    assertDiagnostic(stderr, /marker: conflict/);
    assert.deepEqual(snapshot(dir), before);
  }));

test('a different existing close record still prints the reply and blocks sealing', (t) =>
  withAttempt('marked', true, (dir) => {
    recordSettlementClose(dir, { ...observations, reply: 'earlier reply' });
    const before = snapshot(dir);
    const log = t.mock.method(console, 'log', () => {});
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    assert.deepEqual(close(dir), { marker: 'marked', reply: 'console', settlement: 'blocked' });
    assertPrinted(log);
    assertDiagnostic(stderr, /record: Publication conflict/);
    assert.deepEqual(snapshot(dir), before);
  }));

test('a seal write failure is reported after printing and leaves the close record', (t) =>
  withAttempt('marked', true, (dir) => {
    const before = snapshot(dir);
    const log = t.mock.method(console, 'log', () => {});
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    const link = fs.linkSync;
    t.mock.method(fs, 'linkSync', (source, target) => {
      if (target === path.join(dir, SETTLEMENT_SEAL_FILE)) {
        throw Object.assign(new Error('injected\nseal failure'), { code: 'EIO' });
      }
      return link(source, target);
    });
    assert.deepEqual(close(dir), { marker: 'marked', reply: 'console', settlement: 'failed' });
    assertPrinted(log);
    assertDiagnostic(stderr, /seal or settle: injected seal failure/);
    const record = read(dir, SETTLEMENT_CLOSE_FILE);
    assert.equal(parseSettlementCloseBytes(record).reply, null);
    assert.deepEqual(snapshot(dir), { ...before, [SETTLEMENT_CLOSE_FILE]: record });
  }));

test('a recorded console close can seal when stdout throws', (t) => withAttempt('marked', true, (dir) => {
  const log = t.mock.method(console, 'log', () => { throw new Error('injected stdout failure'); });
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  assert.deepEqual(close(dir), { marker: 'marked', reply: 'console', settlement: 'settled' });
  assertPrinted(log);
  assertDiagnostic(stderr, /reply: injected stdout failure/);
  assert.deepEqual(read(dir, SETTLEMENT_FILE), read(dir, SETTLEMENT_SEAL_FILE));
}));
