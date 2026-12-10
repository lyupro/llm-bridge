/** Verifies the read-only cleanup protection decision for OW-098 7.4i. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { buildSettlementV1, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { settlementCleanupProtection } from '../../src/home/lib/meta/settlement-protection.mjs';
import { decideAttemptMarker } from '../../src/home/lib/runner/run-attempt-close.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { makeChainRoot } from './test-fixtures.mjs';

// Match the registered attempt and noncanonical seal fixtures in the settlement repair suites.
const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const OTHER_RUN_ID = '23456789-abcd-4efa-9bcd-23456789abcd';
const registration = {
  version: 1, runId: RUN_ID, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4e5',
  agent: 'codex-build', registeredAt: '2026-12-04T13:40:00.000Z',
  requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const observations = {
  finishedAt: '2026-12-04T13:55:00.000Z',
  endCause: 'completed',
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};
const write = (dir, name, contents) => fs.writeFileSync(path.join(dir, name), contents, 'utf8');

function withAttempt(work, { status = { state: 'finished', status: 'OK', [SETTLEMENT_GENERATION_STATUS_KEY]: 1 },
  registrationBytes = runRegistrationBytes(registration) } = {}) {
  return withTempTree('settlement-protection-', (root) => {
    const runDir = path.join(root, 'project', '2026-12-02_090000.rid1_slug');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, RUN_ID);
    if (registrationBytes !== null) write(runDir, RUN_REGISTRATION_FILE, registrationBytes);
    if (status !== null) write(runDir, 'status.json', JSON.stringify(status));
    write(runDir, 'meta.json', '{"status":"OK","agent":"other","phase":"other"}');
    return work(runDir);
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

function snapshot(dir) {
  return Object.fromEntries(fs.readdirSync(dir).sort().map((name) => {
    const file = path.join(dir, name);
    const entry = fs.lstatSync(file);
    if (entry.isSymbolicLink()) return [name, { target: fs.readlinkSync(file) }];
    return [name, entry.isDirectory() ? snapshot(file) : fs.readFileSync(file)];
  }));
}

function danglingLink(dir, name) {
  const file = path.join(dir, name);
  fs.symlinkSync(path.join(dir, 'missing-target'), file, process.platform === 'win32' ? 'junction' : 'file');
  assert.ok(fs.lstatSync(file).isSymbolicLink());
  assert.throws(() => fs.readFileSync(file), { code: 'ENOENT' });
}

function assertDecision(runDir, protectedRun, reason) {
  const result = settlementCleanupProtection(runDir);
  assert.deepEqual(result, { protected: protectedRun, reason });
  assert.ok(Object.isFrozen(result));
}

function assertUnchanged(runDir, protectedRun, reason) {
  const before = snapshot(runDir);
  assertDecision(runDir, protectedRun, reason);
  assert.deepEqual(snapshot(runDir), before);
}

const markedName = '2026-12-02_090000.rid1_slug';
const unmarkedName = '2026-12-02_090000_slug';
for (const [label, name, arrange, protectedRun, reason] of [
  ['a bare D18 folder', markedName, () => {}, true, 'registration-incomplete'],
  ['a bare unmarked folder', unmarkedName, () => {}, false, 'legacy'],
  ['a D18 folder with only a run ID', markedName, (dir) => publishRunId(dir, RUN_ID), false, 'legacy'],
  ['a D18 folder with only status without a generation', markedName,
    (dir) => write(dir, 'status.json', '{"state":"running"}'), false, 'legacy'],
  ['a D18 folder with only a dangling status', markedName,
    (dir) => danglingLink(dir, 'status.json'), true, 'marker-integrity'],
  ['a D18 folder with only a dangling run ID', markedName,
    (dir) => danglingLink(dir, RUN_ID_FILE), false, 'legacy'],
]) {
  test(`${label} is ${reason}`, () => withTempTree('settlement-protection-', (root) => {
    const dir = path.join(root, 'project', name);
    fs.mkdirSync(dir, { recursive: true });
    arrange(dir);
    assertUnchanged(dir, protectedRun, reason);
  }));
}

test('a bare folder passed by its D18 alias is registration-incomplete', () => withTempTree('settlement-protection-', (root) => {
  const project = path.join(root, 'project');
  const target = path.join(project, unmarkedName);
  const alias = path.join(project, markedName);
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assertUnchanged(alias, true, 'registration-incomplete');
}));

// OW-098 7.4i uses the closer's marker verdict before applying cleanup-specific checks.
for (const [marker, diagnostic, protectedRun, reason, options] of [
  ['marked', null, true, 'unreceipted', {}],
  ['absent', null, false, 'legacy', { registrationBytes: null, status: null }],
  ['integrity', 'marker: generation 2', true, 'marker-integrity', {
    registrationBytes: runRegistrationBytes({ ...registration, settlementGeneration: 2 }),
    status: { [SETTLEMENT_GENERATION_STATUS_KEY]: 2 },
  }],
]) {
  test(`cleanup and close agree on settlement marker verdict ${marker}`, () => withAttempt((dir) => {
    const closeDecision = decideAttemptMarker(dir);
    assert.equal(closeDecision.marker, marker);
    assert.equal(closeDecision.diagnostic, diagnostic);
    assertDecision(dir, protectedRun, reason);
  }, options));
}

for (const state of ['finished', 'abandoned']) {
  test(`an unmarked ${state} run is legacy`, () => {
    const name = '2026-12-02_090000_slug';
    const project = makeChainRoot([{ name, state, meta: { status: 'OK' } }]);
    assertUnchanged(path.join(project, name), false, 'legacy');
  });
}

test('a recorded run ID alone does not mark a settlement attempt', () => withAttempt((dir) => {
  assertUnchanged(dir, false, 'legacy');
}, { registrationBytes: null, status: null }));

for (const [label, options, arrange] of [
  ['a status marker without registration', { registrationBytes: null }, () => {}],
  ['a malformed registration', { registrationBytes: '{' }, () => {}],
  ['a registration for a different run', {
    registrationBytes: runRegistrationBytes({ ...registration, runId: OTHER_RUN_ID }),
  }, () => {}],
  ['an unsupported generation', {
    registrationBytes: runRegistrationBytes({ ...registration, settlementGeneration: 2 }),
    status: { [SETTLEMENT_GENERATION_STATUS_KEY]: 2 },
  }, () => {}],
  ['a dangling registration', { registrationBytes: null, status: { state: 'finished' } },
    (dir) => danglingLink(dir, RUN_REGISTRATION_FILE)],
  ['a dangling status', { registrationBytes: null, status: null }, (dir) => danglingLink(dir, 'status.json')],
]) {
  test(`${label} protects the attempt even with matching artifacts`, () => withAttempt((dir) => {
    const seal = fixtureSeal();
    write(dir, SETTLEMENT_FILE, seal);
    write(dir, SETTLEMENT_SEAL_FILE, seal);
    arrange(dir);
    assertUnchanged(dir, true, 'marker-integrity');
  }, options));
}

test('a valid registration marks an attempt without a status marker', () => withAttempt((dir) => {
  assertUnchanged(dir, true, 'unreceipted');
}, { status: { state: 'finished' } }));

test('a seal alone leaves the attempt unreceipted', () => withAttempt((dir) => {
  write(dir, SETTLEMENT_SEAL_FILE, fixtureSeal());
  assertUnchanged(dir, true, 'unreceipted');
}));

const invalidArtifacts = [
  ['malformed JSON', (dir, file) => write(dir, file, '{')],
  ['an invalid schema', (dir, file) => write(dir, file, '{}')],
  ['another run ID', (dir, file) => write(dir, file, fixtureSeal(OTHER_RUN_ID))],
  ['an unreadable entry', (dir, file) => fs.mkdirSync(path.join(dir, file))],
  ['a dangling entry', danglingLink],
];

for (const [label, arrange] of invalidArtifacts) {
  test(`a receipt with ${label} is invalid`, () => withAttempt((dir) => {
    write(dir, SETTLEMENT_SEAL_FILE, fixtureSeal());
    arrange(dir, SETTLEMENT_FILE);
    assertUnchanged(dir, true, 'receipt-invalid');
  }));

  test(`a seal with ${label} is invalid`, () => withAttempt((dir) => {
    write(dir, SETTLEMENT_FILE, fixtureSeal());
    arrange(dir, SETTLEMENT_SEAL_FILE);
    assertUnchanged(dir, true, 'seal-invalid');
  }));
}

test('a receipt without a seal keeps protection', () => withAttempt((dir) => {
  write(dir, SETTLEMENT_FILE, fixtureSeal());
  assertUnchanged(dir, true, 'seal-invalid');
}));

test('equivalent settlement records with different bytes keep protection', () => withAttempt((dir) => {
  const seal = fixtureSeal();
  write(dir, SETTLEMENT_SEAL_FILE, seal);
  write(dir, SETTLEMENT_FILE, seal.toString('utf8').trim());
  assertUnchanged(dir, true, 'receipt-mismatch');
}));

test('an exact noncanonical receipt and seal release settlement protection', () => withAttempt((dir) => {
  const seal = fixtureSeal();
  write(dir, SETTLEMENT_SEAL_FILE, seal);
  write(dir, SETTLEMENT_FILE, seal);
  assertUnchanged(dir, false, 'settled');
}));

test('settlement artifacts must agree with the registration read before the run ID changed', (t) => withAttempt((dir) => {
  const otherSeal = fixtureSeal(OTHER_RUN_ID);
  write(dir, SETTLEMENT_FILE, otherSeal);
  write(dir, SETTLEMENT_SEAL_FILE, otherSeal);
  const before = snapshot(dir);
  const runIdFile = path.join(dir, RUN_ID_FILE);
  const readFileSync = fs.readFileSync;
  let receiptRead = false;
  const read = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === path.join(dir, SETTLEMENT_FILE)) receiptRead = true;
    if (file === runIdFile && receiptRead) return JSON.stringify({ version: 1, runId: OTHER_RUN_ID });
    return readFileSync(file, ...args);
  });
  try {
    assertDecision(dir, true, 'receipt-invalid');
  } finally {
    read.mock.restore();
  }
  assert.deepEqual(snapshot(dir), before);
}));

test('a missing or non-directory run path cannot be inspected', () => withAttempt((dir) => {
  assertDecision(path.join(dir, 'missing'), true, 'uninspectable');
  assertDecision(path.join(dir, 'meta.json'), true, 'uninspectable');
}));

for (const [method, target] of [
  ['readdirSync', (dir) => dir],
  ['lstatSync', (dir) => path.join(dir, SETTLEMENT_FILE)],
]) {
  test(`a denied ${method} keeps protection`, (t) => withAttempt((dir) => {
    const before = snapshot(dir);
    const inspect = fs[method];
    const mock = t.mock.method(fs, method, (file, ...args) => {
      if (file === target(dir)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return inspect(file, ...args);
    });
    try {
      assertDecision(dir, true, 'uninspectable');
    } finally {
      mock.mock.restore();
    }
    assert.deepEqual(snapshot(dir), before);
  }));
}
