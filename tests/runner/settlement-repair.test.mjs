/** Verifies OW-098 7.4h repair discovery, evidence checks, and publication under the attempt gate. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { settlementCloseBytes, SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_INTENT_FILE } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import {
  parseSettlementBytes, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE,
} from '../../src/home/lib/meta/run-settlement.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { collectRunSettlementFacts } from '../../src/home/lib/runner/run-settlement-facts.mjs';
import { sealRunSettlement } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import {
  detectSettlementRepair, repairSettlementUnderGate,
} from '../../src/home/lib/runner/settlement-repair.mjs';
import { repairReceiptFromSeal } from '../../src/home/lib/runner/settlement-repair-seal.mjs';
import { DEAD_PID } from '../meta/test-fixtures.mjs';
import { withTempTree } from '../temp-tree.mjs';

// Match the on-disk attempt layout and registration in settlement-repair-seal.test.mjs.
const runName = '2026-12-02_090000.rid1_slug';
const runId = '12345678-9abc-4def-8abc-123456789abc';
const otherRunId = '23456789-abcd-4efa-9bcd-23456789abcd';
const registration = {
  version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4e5',
  agent: 'codex-build', registeredAt: '2026-12-04T13:40:00.000Z',
  requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const finishedAt = '2026-12-04T13:55:00.000Z';
const reply = 'Résumé ✓\nSecond line';
const replyBytes = Buffer.from(`${reply}\n`, 'utf8');
const close = {
  version: 1, runId, finishedAt, endCause: 'completed', endCauseReason: null, reply,
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};
const verdict = { status: 'OK', finished_at: finishedAt, agent: 'drifted', phase: 'other' };
const status = { state: 'finished', status: 'OK', finished_at: finishedAt, [SETTLEMENT_GENERATION_STATUS_KEY]: 1 };
const owner = {
  version: 1, runId, generation: 2, updatedAt: registration.registeredAt, handoff: null,
  owner: { role: 'worker', pid: DEAD_PID, processStartedAt: Date.parse(registration.registeredAt) },
};
const dead = { kill: () => { throw Object.assign(new Error('departed'), { code: 'ESRCH' }); } };
const liveSignal = { kill: () => {} };
const foreign = { ...liveSignal, probe: () => owner.owner.processStartedAt + 60_000 };
const recovery = {
  automatic: true, child: '2026-12-02_090100.rid1_slug', child_run_id: otherRunId, reserved_at: finishedAt,
};
const reserved = { disposition: 'reserved', childRunId: otherRunId, reason: null };
const recoveryRefused = { reason: 'policy refusal', at: finishedAt };
const refusedRecovery = { disposition: 'refused', childRunId: null, reason: recoveryRefused.reason };
const write = (dir, file, contents) => fs.writeFileSync(path.join(dir, file), contents, 'utf8');

function withAttempt(work, overrides = {}) {
  return withTempTree('settlement-repair-', (root) => {
    const runDir = path.join(root, 'project', runName);
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    const records = {
      [RUN_REGISTRATION_FILE]: runRegistrationBytes(registration),
      [ATTEMPT_OWNER_FILE]: attemptOwnerBytes(owner),
      [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes(close),
      'meta.json': JSON.stringify(verdict),
      'status.json': JSON.stringify(status),
      ...overrides,
    };
    for (const [file, contents] of Object.entries(records)) {
      if (contents !== null) write(runDir, file, contents);
    }
    return work(runDir, { gated: true, runDir, runId });
  });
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
  fs.symlinkSync(path.join(dir, 'missing-target'), path.join(dir, name),
    process.platform === 'win32' ? 'junction' : 'file');
  assert.throws(() => fs.readFileSync(path.join(dir, name)), { code: 'ENOENT' });
}

function assertFrozen(result, expected) {
  assert.deepEqual(result, expected);
  assert.ok(Object.isFrozen(result));
}

function assertUnchanged(runDir, gate, expected, identityOptions = dead) {
  const before = snapshot(runDir);
  assertFrozen(repairSettlementUnderGate(runDir, gate, { identityOptions }), expected);
  assert.deepEqual(snapshot(runDir), before);
}

const noClose = { [SETTLEMENT_CLOSE_FILE]: null };
const noVerdict = { ...noClose, 'meta.json': null };

for (const [kind, overrides] of [
  ['receipted', { [SETTLEMENT_FILE]: 'receipt', [SETTLEMENT_SEAL_FILE]: 'seal', [SETTLEMENT_INTENT_FILE]: 'intent' }],
  ['seal-only', { [SETTLEMENT_SEAL_FILE]: 'seal', [SETTLEMENT_INTENT_FILE]: 'intent' }],
  ['intent', { [SETTLEMENT_INTENT_FILE]: 'intent' }],
  ['close', {}],
  ['verdict-only', noClose],
  ['none', noVerdict],
]) {
  test(`detection classifies ${kind} without writing`, () => withAttempt((runDir) => {
    const before = snapshot(runDir);
    assertFrozen(detectSettlementRepair(runDir), { kind });
    assert.deepEqual(snapshot(runDir), before);
  }, overrides));
}

for (const [label, overrides] of [
  ['unmarked', { [RUN_REGISTRATION_FILE]: null, 'status.json': '{"state":"finished"}' }],
  ['integrity-failed', { [RUN_REGISTRATION_FILE]: '{' }],
]) {
  test(`detection reads no repair evidence in an ${label} folder`, (t) => withAttempt((runDir) => {
    const candidates = new Set([SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, SETTLEMENT_INTENT_FILE, SETTLEMENT_CLOSE_FILE, 'meta.json']);
    const calls = ['lstatSync', 'statSync', 'readFileSync'].map((method) => t.mock.method(fs, method));
    try {
      assertFrozen(detectSettlementRepair(runDir), { kind: 'none' });
      for (const spy of calls) {
        assert.ok(spy.mock.calls.every(({ arguments: [file] }) => !candidates.has(path.basename(file))));
      }
    } finally {
      for (const spy of calls) spy.mock.restore();
    }
  }, overrides));
}

for (const [file, kind] of [[SETTLEMENT_SEAL_FILE, 'seal-only'], [SETTLEMENT_CLOSE_FILE, 'close']]) {
  test(`detection treats dangling ${file} as present`, () => withAttempt((runDir) => {
    danglingLink(runDir, file);
    assertFrozen(detectSettlementRepair(runDir), { kind });
  }, { [file]: null }));
}

for (const [label, frozenReply, existing, identityOptions] of [
  ['missing file reply by a dead writer', reply, null, dead],
  ['matching file reply by a positively foreign writer', reply, replyBytes, foreign],
  ['console route', null, null, dead],
]) {
  test(`repairs a close with ${label} and preserves all earlier bytes`, () => withAttempt((runDir, gate) => {
    write(runDir, 'task.md', 'Immutable task\n');
    const before = snapshot(runDir);
    assertFrozen(repairSettlementUnderGate(runDir, gate, { identityOptions }), { outcome: 'settled' });
    const after = snapshot(runDir);
    const seal = after[SETTLEMENT_SEAL_FILE];
    assert.deepEqual(after, {
      ...before, ...(frozenReply === null ? {} : { 'reply.txt': replyBytes }),
      [SETTLEMENT_SEAL_FILE]: seal, [SETTLEMENT_FILE]: seal,
    });
    const facts = parseSettlementBytes(seal);
    assert.equal(facts.runId, runId);
    assert.equal(facts.agent, registration.agent);
    assert.equal(facts.phase, registration.phase);
    assert.deepEqual(facts.repositoryIdentity, registration.repositoryIdentity);
    assert.equal(facts.outcome, verdict.status);
    assert.equal(facts.finishedAt, close.finishedAt);
    assert.equal(facts.endCause, close.endCause);
    assert.deepEqual(facts.recoveryDecision, close.recoveryDecision);
    assert.deepEqual(facts.artifacts, {
      task: { path: 'task.md', sha256: createHash('sha256').update(before['task.md']).digest('hex'), reason: null },
      report: { path: 'report.md', sha256: null, reason: 'absent' },
    });
    assertUnchanged(runDir, gate, { outcome: 'already_receipted' }, liveSignal);
  }, { [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes({ ...close, reply: frozenReply }), 'reply.txt': existing }));
}

for (const [label, statusFields, recoveryDecision] of [
  ['a matching reservation with no child directory', { recovery }, reserved],
  ['a matching refusal', { recovery_refused: recoveryRefused }, refusedRecovery],
  ['an automatic child parent marker', {
    recovery: { automatic: true, attempt: 2, parent: 'parent', reserved_at: finishedAt }, resumed_from: 'parent',
  }, close.recoveryDecision],
]) {
  test(`repairs a close with ${label}`, () => withAttempt((runDir, gate) => {
    assertFrozen(repairSettlementUnderGate(runDir, gate, { identityOptions: dead }), { outcome: 'settled' });
    const seal = fs.readFileSync(path.join(runDir, SETTLEMENT_SEAL_FILE));
    assert.deepEqual(parseSettlementBytes(seal).recoveryDecision, recoveryDecision);
  }, {
    [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes({ ...close, recoveryDecision }),
    'status.json': JSON.stringify({ ...status, ...statusFields }),
  }));
}

for (const [reason, probe] of [
  ['writer-alive', () => owner.owner.processStartedAt],
  ['writer-unverified', () => null],
]) {
  test(`defers when ${reason}`, (t) => withAttempt((runDir, gate) => {
    const kill = t.mock.fn();
    assertUnchanged(runDir, gate, { outcome: 'deferred', reason }, { kill, probe });
    assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[owner.owner.pid, 0]]);
  }));
}

for (const [label, reason, overrides] of [
  ['orphan close', 'registration-invalid', { [RUN_REGISTRATION_FILE]: null }],
  ['malformed registration', 'registration-invalid', { [RUN_REGISTRATION_FILE]: '{' }],
  ['foreign registration', 'registration-invalid', {
    [RUN_REGISTRATION_FILE]: runRegistrationBytes({ ...registration, runId: otherRunId }),
  }],
  ['malformed close', 'close-invalid', { [SETTLEMENT_CLOSE_FILE]: '{' }],
  ['foreign close', 'close-invalid', { [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes({ ...close, runId: otherRunId }) }],
  ['missing verdict', 'verdict-invalid', { 'meta.json': null }],
  ['malformed verdict', 'verdict-invalid', { 'meta.json': '{' }],
  ['unrecognized verdict', 'verdict-invalid', { 'meta.json': JSON.stringify({ ...verdict, status: 'OTHER' }) }],
  ['foreign verdict', 'verdict-invalid', { 'meta.json': JSON.stringify({ ...verdict, runId: otherRunId }) }],
  ['invalid verdict time', 'verdict-invalid', { 'meta.json': JSON.stringify({ ...verdict, finished_at: 'bad' }) }],
  ['missing status', 'status-invalid', { 'status.json': null }],
  ['malformed status', 'status-invalid', { 'status.json': '{' }],
  ['foreign status', 'status-invalid', { 'status.json': JSON.stringify({ ...status, run_id: otherRunId }) }],
  ['invalid status time', 'status-invalid', { 'status.json': JSON.stringify({ ...status, finished_at: null }) }],
  ['running status', 'status-not-final', { 'status.json': JSON.stringify({ ...status, state: 'running' }) }],
  ['unknown state', 'status-not-final', { 'status.json': JSON.stringify({ ...status, state: 'other' }) }],
  ['conflicting outcome', 'records-disagree', { 'status.json': JSON.stringify({ ...status, status: 'FAIL' }) }],
  ['conflicting verdict time', 'records-disagree', {
    'meta.json': JSON.stringify({ ...verdict, finished_at: registration.registeredAt }),
  }],
  ['conflicting close time', 'records-disagree', {
    [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes({ ...close, finishedAt: registration.registeredAt }),
  }],
  ['conflicting recovery reservation', 'recovery-disagree', { 'status.json': JSON.stringify({ ...status, recovery }) }],
  ['reserved close without a recovery pointer', 'recovery-disagree', {
    [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes({ ...close, recoveryDecision: reserved }),
  }],
  ['wrong reserved child', 'recovery-disagree', {
    [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes({ ...close, recoveryDecision: { ...reserved, childRunId: runId } }),
    'status.json': JSON.stringify({ ...status, recovery }),
  }],
  ['malformed recovery reservation', 'recovery-disagree', {
    [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes({ ...close, recoveryDecision: reserved }),
    'status.json': JSON.stringify({ ...status, recovery: { ...recovery, child: '../child' } }),
  }],
  ['recovery reservation with an invalid timestamp', 'recovery-disagree', {
    [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes({ ...close, recoveryDecision: reserved }),
    'status.json': JSON.stringify({ ...status, recovery: { ...recovery, reserved_at: 'invalid' } }),
  }],
  ['recovery reservation pointing to its own run', 'recovery-disagree', {
    [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes({ ...close, recoveryDecision: reserved }),
    'status.json': JSON.stringify({ ...status, recovery: { ...recovery, child: runName } }),
  }],
  ['conflicting recovery refusal', 'recovery-disagree', {
    [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes({ ...close, recoveryDecision: refusedRecovery }),
    'status.json': JSON.stringify({ ...status, recovery_refused: { ...recoveryRefused, reason: 'other' } }),
  }],
  ['missing owner', 'owner-invalid', { [ATTEMPT_OWNER_FILE]: null }],
  ['malformed owner', 'owner-invalid', { [ATTEMPT_OWNER_FILE]: '{' }],
  ['foreign owner', 'owner-invalid', { [ATTEMPT_OWNER_FILE]: attemptOwnerBytes({ ...owner, runId: otherRunId }) }],
  ['different reply bytes', 'reply-conflict', { 'reply.txt': reply }],
  ['reply file on the console route', 'reply-conflict', {
    [SETTLEMENT_CLOSE_FILE]: settlementCloseBytes({ ...close, reply: null }), 'reply.txt': replyBytes,
  }],
  ['orphan receipt', 'receipt-without-seal', { [SETTLEMENT_FILE]: 'receipt' }],
  ['verdict without close facts', 'close-facts-missing', noClose],
  ['malformed intent', 'intent-invalid', { [SETTLEMENT_INTENT_FILE]: 'intent' }],
]) {
  test(`refuses ${label} without changing any entry`, () => withAttempt((runDir, gate) => {
    assertUnchanged(runDir, gate, { outcome: 'refused', reason });
  }, overrides));
}

for (const [file, reason] of [
  [RUN_REGISTRATION_FILE, 'registration-invalid'], [SETTLEMENT_CLOSE_FILE, 'close-invalid'],
  ['meta.json', 'verdict-invalid'], ['status.json', 'status-invalid'],
  [ATTEMPT_OWNER_FILE, 'owner-invalid'], ['reply.txt', 'reply-conflict'],
]) {
  for (const [label, arrange] of [
    ['unreadable', (dir) => fs.mkdirSync(path.join(dir, file))],
    ['dangling', (dir) => danglingLink(dir, file)],
  ]) {
    test(`refuses ${label} ${file} without changing any entry`, () => withAttempt((runDir, gate) => {
      arrange(runDir);
      assertUnchanged(runDir, gate, { outcome: 'refused', reason });
    }, { [file]: null }));
  }
}

test('repair returns none without writing when terminal clues are absent', () => withAttempt((runDir, gate) => {
  assertUnchanged(runDir, gate, { outcome: 'none' });
}, noVerdict));

test('repair rechecks the saved intent after an earlier close hint', () => withAttempt((runDir, gate) => {
  assertFrozen(detectSettlementRepair(runDir), { kind: 'close' });
  danglingLink(runDir, SETTLEMENT_INTENT_FILE);
  assertUnchanged(runDir, gate, { outcome: 'refused', reason: 'intent-invalid' });
}));

for (const [file, retryOutcome] of [
  [SETTLEMENT_SEAL_FILE, 'settled'],
  [SETTLEMENT_FILE, 'receipted'],
]) {
  test(`retries an interrupted ${file} publication from durable evidence`, (t) => withAttempt((runDir, gate) => {
    const before = snapshot(runDir);
    const linkSync = fs.linkSync;
    const link = t.mock.method(fs, 'linkSync', (source, destination) => {
      if (destination === path.join(runDir, file)) throw Object.assign(new Error('interrupted'), { code: 'EIO' });
      linkSync(source, destination);
    });
    try {
      assert.throws(() => repairSettlementUnderGate(runDir, gate, { identityOptions: dead }), { code: 'EIO' });
    } finally {
      link.mock.restore();
    }

    const partial = snapshot(runDir);
    const seal = partial[SETTLEMENT_SEAL_FILE];
    assert.deepEqual(partial, {
      ...before, 'reply.txt': replyBytes, ...(seal === undefined ? {} : { [SETTLEMENT_SEAL_FILE]: seal }),
    });
    assert.equal(seal !== undefined, file === SETTLEMENT_FILE);
    const identityOptions = file === SETTLEMENT_FILE ? liveSignal : dead;
    assertFrozen(repairSettlementUnderGate(runDir, gate, { identityOptions }), { outcome: retryOutcome });
    const after = snapshot(runDir);
    const recoveredSeal = seal ?? after[SETTLEMENT_SEAL_FILE];
    assert.deepEqual(after, { ...partial, [SETTLEMENT_SEAL_FILE]: recoveredSeal, [SETTLEMENT_FILE]: recoveredSeal });
  }));
}

test('seal repair takes precedence over intent and drifted earlier evidence', () => withAttempt((runDir, gate) => {
  sealRunSettlement(runDir, collectRunSettlementFacts(runDir, { ...close, registration }));
  for (const file of ['status.json', 'meta.json', ATTEMPT_OWNER_FILE, SETTLEMENT_CLOSE_FILE, SETTLEMENT_INTENT_FILE]) {
    write(runDir, file, '{');
  }
  const before = snapshot(runDir);
  assertFrozen(repairSettlementUnderGate(runDir, gate), { outcome: 'receipted' });
  assert.deepEqual(snapshot(runDir), { ...before, [SETTLEMENT_FILE]: before[SETTLEMENT_SEAL_FILE] });
  assertUnchanged(runDir, gate, repairReceiptFromSeal(runDir, gate));
  write(runDir, SETTLEMENT_FILE, 'conflicting receipt');
  assertUnchanged(runDir, gate, repairReceiptFromSeal(runDir, gate));
}));

test('refuses a missing or wrong-directory gate before reading anything', (t) => withAttempt((runDir, gate) => {
  const reads = ['statSync', 'lstatSync', 'readdirSync', 'readFileSync'].map((method) => t.mock.method(fs, method));
  try {
    assert.throws(() => repairSettlementUnderGate(runDir), { code: 'EATTEMPTGATE' });
    assert.throws(() => repairSettlementUnderGate(runDir, { ...gate, runDir: path.dirname(runDir) }),
      { code: 'EATTEMPTGATE' });
    for (const read of reads) assert.equal(read.mock.callCount(), 0);
  } finally {
    for (const read of reads) read.mock.restore();
  }
}));

test('a replaced recorded run ID invalidates the previously held gate', () => withAttempt((runDir, gate) => {
  write(runDir, RUN_ID_FILE, JSON.stringify({ version: 1, runId: otherRunId }));
  const before = snapshot(runDir);
  assert.throws(() => repairSettlementUnderGate(runDir, gate), { code: 'EATTEMPTGATE' });
  assert.deepEqual(snapshot(runDir), before);
}));
