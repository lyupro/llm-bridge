/** Verifies that OW-098 7.4h repair publishes only the original seal bytes under the attempt gate. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { buildSettlementV1, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { PUBLISH_CONFLICT } from '../../src/home/lib/publish-once.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { SETTLEMENT_INTEGRITY, settleRun } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { repairReceiptFromSeal } from '../../src/home/lib/runner/settlement-repair-seal.mjs';
import { withTempTree } from '../temp-tree.mjs';

const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const OTHER_RUN_ID = '23456789-abcd-4efa-9bcd-23456789abcd';

// The marked-close fixture in run-settlement-seal.test.mjs is local to that suite.
const registration = {
  version: 1,
  runId: RUN_ID,
  settlementGeneration: 1,
  orderId: 'OW-098',
  phase: '7.4e5',
  agent: 'codex-build',
  registeredAt: '2026-12-04T13:40:00.000Z',
  requestedModel: 'test-model',
  requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const observations = {
  finishedAt: '2026-12-04T13:55:00.000Z',
  endCause: 'completed',
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};
const write = (dir, file, contents) => fs.writeFileSync(path.join(dir, file), contents, 'utf8');

function withAttempt(work) {
  return withTempTree('settlement-repair-seal-', (root) => {
    const runDir = path.join(root, 'project', '2026-12-02_090000.rid1_slug');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, RUN_ID);
    write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes(registration));
    write(runDir, 'status.json', JSON.stringify({ status: 'OK', [SETTLEMENT_GENERATION_STATUS_KEY]: 1 }));
    write(runDir, 'meta.json', '{"status":"OK","agent":"other","phase":"other"}');
    return work(runDir, { gated: true, runDir, runId: RUN_ID });
  });
}

function fixtureSeal(runId = RUN_ID) {
  const { orderId, phase, agent, repositoryIdentity, registeredAt, requestedModel, requestedModelSource } = registration;
  const facts = buildSettlementV1({
    version: 1, runId, orderId, phase, agent, repositoryIdentity, registeredAt, ...observations,
    lifecycle: 'terminal', outcome: 'OK', outcomeReason: null, endCauseReason: null,
    artifacts: {
      task: { path: 'task.md', sha256: null, reason: 'absent' },
      report: { path: 'report.md', sha256: null, reason: 'absent' },
    },
    delivery: {
      stdinSha256: null, taskBodySha256: null, bodyIncludedAndWriteCompleted: null,
      resumedFromRunId: null, reason: 'not_captured',
    },
    model: {
      served: null, servedSource: null, servedReason: 'not_reported',
      requested: requestedModel, requestedSource: requestedModelSource,
    },
  });
  return Buffer.from(` ${JSON.stringify(facts)}\r\n`, 'utf8');
}

function snapshot(runDir) {
  return Object.fromEntries(fs.readdirSync(runDir).sort().map((name) => {
    const file = path.join(runDir, name);
    const entry = fs.lstatSync(file);
    if (entry.isSymbolicLink()) return [name, { target: fs.readlinkSync(file) }];
    if (entry.isDirectory()) return [name, snapshot(file)];
    return [name, fs.readFileSync(file)];
  }));
}

function danglingLink(runDir, name) {
  const file = path.join(runDir, name);
  fs.symlinkSync(path.join(runDir, 'missing-target'), file, process.platform === 'win32' ? 'junction' : 'file');
  assert.ok(fs.lstatSync(file).isSymbolicLink());
  assert.throws(() => fs.readFileSync(file), { code: 'ENOENT' });
}

function assertOutcome(result, expected) {
  assert.deepEqual(result, expected);
  assert.ok(Object.isFrozen(result));
}

test('repairs exact noncanonical seal bytes without reading drifted close evidence', (t) => withAttempt((runDir, gate) => {
  const seal = fixtureSeal();
  write(runDir, SETTLEMENT_SEAL_FILE, seal);
  for (const file of ['meta.json', 'status.json', SETTLEMENT_CLOSE_FILE, 'reply.txt']) write(runDir, file, '{');
  const before = snapshot(runDir);

  const read = t.mock.method(fs, 'readFileSync');
  try {
    assertOutcome(repairReceiptFromSeal(runDir, gate), { outcome: 'receipted' });
    const readNames = new Set(read.mock.calls.map(({ arguments: [file] }) => path.basename(file)));
    assert.deepEqual(readNames, new Set([RUN_ID_FILE, SETTLEMENT_SEAL_FILE]));
  } finally {
    read.mock.restore();
  }
  assert.deepEqual(snapshot(runDir), { ...before, [SETTLEMENT_FILE]: seal });

  const after = snapshot(runDir);
  assertOutcome(repairReceiptFromSeal(runDir, gate), { outcome: 'already_receipted' });
  assert.deepEqual(snapshot(runDir), after);
}));

for (const [label, arrange, expected, settleExpected] of [
  ['neither artifact', () => {}, { outcome: 'unsealed' }, { outcome: 'unsealed' }],
  ['a receipt without a seal', (dir) => write(dir, SETTLEMENT_FILE, fixtureSeal()),
    { outcome: 'refused', reason: 'receipt-without-seal' }, { outcome: 'existing' }],
  ['a byte conflict', (dir) => {
    const seal = fixtureSeal();
    write(dir, SETTLEMENT_SEAL_FILE, seal);
    write(dir, SETTLEMENT_FILE, seal.toString('utf8').trim());
  }, { outcome: 'refused', reason: 'receipt-conflict' }, { code: PUBLISH_CONFLICT }],
  ['malformed seal JSON', (dir) => write(dir, SETTLEMENT_SEAL_FILE, '{'),
    { outcome: 'refused', reason: 'seal-invalid' }, { code: SETTLEMENT_INTEGRITY }],
  ['an invalid seal schema', (dir) => write(dir, SETTLEMENT_SEAL_FILE, JSON.stringify({ runId: RUN_ID })),
    { outcome: 'refused', reason: 'seal-invalid' }, { code: SETTLEMENT_INTEGRITY }],
  ['a seal for another run', (dir) => write(dir, SETTLEMENT_SEAL_FILE, fixtureSeal(OTHER_RUN_ID)),
    { outcome: 'refused', reason: 'seal-invalid' }, { code: SETTLEMENT_INTEGRITY }],
  ['an unreadable seal', (dir) => fs.mkdirSync(path.join(dir, SETTLEMENT_SEAL_FILE)),
    { outcome: 'refused', reason: 'seal-invalid' }, { code: SETTLEMENT_INTEGRITY }],
  ['a dangling seal', (dir) => danglingLink(dir, SETTLEMENT_SEAL_FILE),
    { outcome: 'refused', reason: 'seal-invalid' }, { code: SETTLEMENT_INTEGRITY }],
  ['an unreadable receipt with a valid seal', (dir) => {
    write(dir, SETTLEMENT_SEAL_FILE, fixtureSeal());
    fs.mkdirSync(path.join(dir, SETTLEMENT_FILE));
  }, { outcome: 'refused', reason: 'receipt-invalid' }, { code: PUBLISH_CONFLICT }],
  ['a dangling receipt with a valid seal', (dir) => {
    write(dir, SETTLEMENT_SEAL_FILE, fixtureSeal());
    danglingLink(dir, SETTLEMENT_FILE);
  }, { outcome: 'refused', reason: 'receipt-invalid' }, { code: PUBLISH_CONFLICT }],
  ['a dangling receipt without a seal', (dir) => danglingLink(dir, SETTLEMENT_FILE),
    { outcome: 'refused', reason: 'receipt-invalid' }, { code: SETTLEMENT_INTEGRITY }],
]) {
  test(`repair handles ${label} without changing any entry`, () => withAttempt((runDir, gate) => {
    arrange(runDir);
    const before = snapshot(runDir);
    assertOutcome(repairReceiptFromSeal(runDir, gate), expected);
    assert.deepEqual(snapshot(runDir), before);

    if ('code' in settleExpected) assert.throws(() => settleRun(runDir), settleExpected);
    else assert.deepEqual(settleRun(runDir), settleExpected);
    assert.deepEqual(snapshot(runDir), before);
  }));
}

test('settleRun still publishes then reuses the same fixture seal', () => withAttempt((runDir, gate) => {
  const seal = fixtureSeal();
  write(runDir, SETTLEMENT_SEAL_FILE, seal);
  const before = snapshot(runDir);
  assert.deepEqual(settleRun(runDir), { outcome: 'published' });
  assert.deepEqual(settleRun(runDir), { outcome: 'existing' });
  assertOutcome(repairReceiptFromSeal(runDir, gate), { outcome: 'already_receipted' });
  assert.deepEqual(snapshot(runDir), { ...before, [SETTLEMENT_FILE]: seal });
}));

for (const [label, createReceipt, expected] of [
  ['identical', (dir, seal) => write(dir, SETTLEMENT_FILE, seal), { outcome: 'already_receipted' }],
  ['different', (dir) => write(dir, SETTLEMENT_FILE, 'other'), { outcome: 'refused', reason: 'receipt-conflict' }],
  ['dangling', (dir) => danglingLink(dir, SETTLEMENT_FILE), { outcome: 'refused', reason: 'receipt-invalid' }],
]) {
  test(`repair preserves a concurrent ${label} publication`, (t) => withAttempt((runDir, gate) => {
    const seal = fixtureSeal();
    write(runDir, SETTLEMENT_SEAL_FILE, seal);
    const before = snapshot(runDir);
    const linkSync = fs.linkSync;
    let concurrentReceipt;
    const link = t.mock.method(fs, 'linkSync', (source, destination) => {
      createReceipt(runDir, seal);
      concurrentReceipt = snapshot(runDir)[SETTLEMENT_FILE];
      linkSync(source, destination);
    });
    try {
      assertOutcome(repairReceiptFromSeal(runDir, gate), expected);
    } finally {
      link.mock.restore();
    }
    assert.deepEqual(snapshot(runDir), { ...before, [SETTLEMENT_FILE]: concurrentReceipt });
  }));
}

test('repair rejects a missing gate before any filesystem reads', (t) => withAttempt((runDir) => {
  const reads = ['statSync', 'lstatSync', 'readdirSync', 'readFileSync'].map((method) => t.mock.method(fs, method));
  try {
    assert.throws(() => repairReceiptFromSeal(runDir), { code: 'EATTEMPTGATE' });
    for (const read of reads) assert.equal(read.mock.callCount(), 0);
  } finally {
    for (const read of reads) read.mock.restore();
  }
}));
