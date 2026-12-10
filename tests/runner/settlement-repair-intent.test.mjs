/** Verifies read-only preflight and writer-fenced replay of OW-098 7.4h settlement intents. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { SETTLEMENT_CLOSE_FILE, settlementCloseBytes } from '../../src/home/lib/meta/run-settlement-close.mjs';
import {
  buildSettlementIntent, SETTLEMENT_INTENT_FILE, settlementIntentBytes,
} from '../../src/home/lib/meta/run-settlement-intent.mjs';
import {
  parseSettlementBytes, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, settlementBytes,
} from '../../src/home/lib/meta/run-settlement.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import {
  applySettlementIntent, preflightSettlementIntent,
} from '../../src/home/lib/runner/settlement-intent-apply.mjs';
import { repairSettlementUnderGate } from '../../src/home/lib/runner/settlement-repair.mjs';
import { DEAD_PID } from '../meta/test-fixtures.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const otherRunId = '23456789-abcd-4efa-9bcd-23456789abcd';
const registeredAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const processStartedAt = Date.parse(registeredAt);
const ownerGeneration = 2;
const registration = {
  version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4h',
  agent: 'codex-build', registeredAt, requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const running = { state: 'running', [SETTLEMENT_GENERATION_STATUS_KEY]: 1, retention: { runs: 1 } };
const verdict = { status: 'FAIL', finished_at: finishedAt, reason: 'Clôture' };
const statusPatch = { state: 'failed', status: verdict.status, finished_at: finishedAt };
const finalStatus = { ...running, ...statusPatch };
const close = {
  finishedAt, endCause: 'infrastructure_failure', endCauseReason: null, reply: 'FAIL — clôture\nSecond line',
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};
const v1 = buildSettlementIntent({
  version: 1, runId, ownerGeneration, verdict, statusPatch, close,
  proof: { kind: 'owner_gone', ownerRole: 'worker', ownerPid: 123, ownerGeneration: 1, identity: 'dead' },
});
const v2 = buildSettlementIntent({
  version: 2, runId, ownerGeneration, verdict, statusPatch,
  close: { ...close, endCause: null, endCauseReason: 'not_proven' },
  proof: {
    kind: 'owner_stop_observed', requestId: otherRunId, ownerRole: 'worker', ownerPid: DEAD_PID,
    ownerProcessStartedAt: processStartedAt, ownerGeneration, acceptedAt: registeredAt,
    kill: { method: 'signal', status: 0, error: null },
    childExit: { code: null, signal: 'SIGTERM', observedAt: finishedAt },
  },
});
const stages = [
  ['verdict', 'meta.json'], ['status', 'status.json'], ['close', SETTLEMENT_CLOSE_FILE],
  ['reply', 'reply.txt'], ['seal', SETTLEMENT_SEAL_FILE], ['receipt', SETTLEMENT_FILE],
];
const dead = { kill: () => { throw Object.assign(new Error('departed'), { code: 'ESRCH' }); } };
const write = (dir, file, contents) => fs.writeFileSync(path.join(dir, file), contents, 'utf8');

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

function ownerRecord(intent) {
  return {
    version: 1, runId, generation: ownerGeneration, updatedAt: registeredAt, handoff: null,
    owner: { role: intent.version === 1 ? 'closer' : 'worker', pid: DEAD_PID, processStartedAt },
  };
}

function withAttempt(intent, work) {
  return withTempTree('settlement-repair-intent-', (root) => {
    const runDir = path.join(root, 'project', '2026-12-05_193500.rid1_external');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes(registration));
    write(runDir, ATTEMPT_OWNER_FILE, attemptOwnerBytes(ownerRecord(intent)));
    write(runDir, SETTLEMENT_INTENT_FILE, settlementIntentBytes(intent));
    write(runDir, 'status.json', JSON.stringify(running));
    write(runDir, 'task.md', 'Frozen task\n');
    return work(runDir, { gated: true, runDir, runId });
  });
}

function assertUnchanged(runDir, gate, expected, identityOptions = dead) {
  const before = snapshot(runDir);
  const result = repairSettlementUnderGate(runDir, gate, { identityOptions });
  assert.deepEqual(result, expected);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(snapshot(runDir), before);
}

function assertMissing(runDir, intent, missing) {
  const before = snapshot(runDir);
  const result = preflightSettlementIntent(runDir, intent);
  assert.deepEqual(result, { ok: true, missing });
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.missing));
  assert.deepEqual(snapshot(runDir), before);
}

function assertConflict(runDir, intent, stage) {
  const before = snapshot(runDir);
  const result = preflightSettlementIntent(runDir, intent);
  assert.equal(result.ok, false);
  assert.equal(result.stage, stage);
  assert.ok(result.reason);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(snapshot(runDir), before);
}

test('preflight reports the remaining stages at every publication boundary', () => withAttempt(v1, async (source, gate) => {
  applySettlementIntent(source, gate, v1);
  const published = snapshot(source);
  await withAttempt(v1, (runDir) => {
    assertMissing(runDir, v1, stages.map(([stage]) => stage));
    for (const [index, [, file]] of stages.entries()) {
      write(runDir, file, published[file]);
      assertMissing(runDir, v1, stages.slice(index + 1).map(([stage]) => stage));
    }
  });
}));

for (const intent of [v1, v2]) {
  test(`replays v${intent.version} from every cut while preserving matching bytes`, () =>
    withAttempt(intent, async (source, gate) => {
      applySettlementIntent(source, gate, intent);
      const expected = snapshot(source);
      assert.deepEqual(expected[SETTLEMENT_FILE], expected[SETTLEMENT_SEAL_FILE]);
      const verdictWitness = Buffer.from(`\ufeff${JSON.stringify(verdict)}\r\n`, 'utf8');
      const statusWitness = Buffer.from(`${JSON.stringify(finalStatus)}\r\n`, 'utf8');
      for (let cut = 0; cut < stages.length; cut += 1) {
        await withAttempt(intent, (runDir, replayGate) => {
          for (const [, file] of stages.slice(0, cut)) {
            write(runDir, file, file === 'meta.json' ? verdictWitness :
              file === 'status.json' ? statusWitness : expected[file]);
          }
          const before = snapshot(runDir);
          const result = repairSettlementUnderGate(runDir, replayGate, { identityOptions: dead });
          // OW-098 7.4h-A gives an existing seal precedence over all earlier evidence.
          assert.deepEqual(result, cut === 5 ? { outcome: 'receipted' } :
            { outcome: 'settled', proof: intent.proof.kind }, `cut ${cut}`);
          assert.deepEqual(snapshot(runDir), {
            ...expected,
            'meta.json': cut >= 1 ? before['meta.json'] : expected['meta.json'],
            'status.json': cut >= 2 ? before['status.json'] : expected['status.json'],
          });
          assertUnchanged(runDir, replayGate, { outcome: 'already_receipted' }, {
            kill: () => assert.fail('a sealed attempt needs no process probe'),
          });
        });
      }
    }));

  for (const [label, observedStart, expected] of [
    ['foreign', processStartedAt + 60_000, { outcome: 'settled', proof: intent.proof.kind }],
    ['alive', processStartedAt, { outcome: 'deferred', reason: 'writer-alive' }],
    ['unverified', null, { outcome: 'deferred', reason: 'writer-unverified' }],
  ]) {
    test(`v${intent.version} handles writer state ${label} using the saved owner identity`, (t) =>
      withAttempt(intent, (runDir, gate) => {
        const kill = t.mock.fn();
        const probe = t.mock.fn(() => observedStart);
        if (expected.outcome === 'settled') {
          const before = snapshot(runDir);
          assert.deepEqual(repairSettlementUnderGate(runDir, gate, { identityOptions: { kill, probe } }), expected);
          const after = snapshot(runDir);
          assert.deepEqual(after[SETTLEMENT_FILE], after[SETTLEMENT_SEAL_FILE]);
          assert.deepEqual(after[ATTEMPT_OWNER_FILE], before[ATTEMPT_OWNER_FILE]);
          assert.deepEqual(after[SETTLEMENT_INTENT_FILE], before[SETTLEMENT_INTENT_FILE]);
        } else {
          assertUnchanged(runDir, gate, expected, { kill, probe });
        }
        assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[DEAD_PID, 0]]);
        assert.deepEqual(probe.mock.calls.map(({ arguments: [pid] }) => pid), [DEAD_PID]);
      }));
  }

  const owner = ownerRecord(intent);
  const mismatches = [
    ['generation', { ...owner, generation: ownerGeneration + 1 }],
    ['role', { ...owner, owner: { ...owner.owner, role: intent.version === 1 ? 'worker' : 'closer' } }],
    ['run ID', { ...owner, runId: otherRunId }],
  ];
  if (intent.version === 2) {
    mismatches.push(
      ['PID', { ...owner, owner: { ...owner.owner, pid: DEAD_PID - 1 } }],
      ['start time', { ...owner, owner: { ...owner.owner, processStartedAt: processStartedAt + 1 } }],
    );
  }
  for (const [field, record] of mismatches) {
    test(`v${intent.version} refuses a mismatched owner ${field} before probing`, (t) =>
      withAttempt(intent, (runDir, gate) => {
        const kill = t.mock.fn();
        write(runDir, ATTEMPT_OWNER_FILE, attemptOwnerBytes(record));
        assertUnchanged(runDir, gate, { outcome: 'refused', reason: 'intent-owner-mismatch' }, { kill });
        assert.equal(kill.mock.callCount(), 0);
      }));
  }
}

for (const [label, arrange] of [
  ['malformed', (dir) => write(dir, SETTLEMENT_INTENT_FILE, '{')],
  ['foreign', (dir) => write(dir, SETTLEMENT_INTENT_FILE, settlementIntentBytes({ ...v1, runId: otherRunId }))],
  ['unreadable', (dir) => fs.mkdirSync(path.join(dir, SETTLEMENT_INTENT_FILE))],
  ['dangling', (dir) => danglingLink(dir, SETTLEMENT_INTENT_FILE)],
]) {
  test(`refuses saved intent state ${label} without writing`, (t) => withAttempt(v1, (runDir, gate) => {
    fs.unlinkSync(path.join(runDir, SETTLEMENT_INTENT_FILE));
    arrange(runDir);
    const kill = t.mock.fn();
    assertUnchanged(runDir, gate, { outcome: 'refused', reason: 'intent-invalid' }, { kill });
    assert.equal(kill.mock.callCount(), 0);
  }));
}

for (const [label, stage, arrange] of [
  ['foreign verdict', 'verdict', (dir) => write(dir, 'meta.json', JSON.stringify({ ...verdict, runId: otherRunId }))],
  ['unreadable verdict', 'verdict', (dir) => fs.mkdirSync(path.join(dir, 'meta.json'))],
  ['foreign status', 'status', (dir) => write(dir, 'status.json', JSON.stringify({ ...running, run_id: otherRunId }))],
  ['terminal status', 'status', (dir) => write(dir, 'status.json', JSON.stringify({ ...finalStatus, status: 'OK' }))],
  ['different close', 'close', (dir) => write(dir, SETTLEMENT_CLOSE_FILE,
    settlementCloseBytes({ version: 1, runId, ...close, reply: 'Different reply' }))],
  ['dangling close', 'close', (dir) => danglingLink(dir, SETTLEMENT_CLOSE_FILE)],
  ['different reply', 'reply', (dir) => write(dir, 'reply.txt', 'Unexpected reply\n')],
  ['dangling reply', 'reply', (dir) => danglingLink(dir, 'reply.txt')],
  ['dangling receipt', 'receipt', (dir) => danglingLink(dir, SETTLEMENT_FILE)],
]) {
  test(`preflight fences ${label} before filling missing stages`, () => withAttempt(v1, (runDir, gate) => {
    arrange(runDir);
    assertConflict(runDir, v1, stage);
    assertUnchanged(runDir, gate, { outcome: 'refused', reason: 'intent-prefix-conflict', stage });
  }));
}

test('preflight treats the first valid seal as final and requires its exact bytes in the receipt', () =>
  withAttempt(v1, async (source, gate) => {
    applySettlementIntent(source, gate, v1);
    const bytes = fs.readFileSync(path.join(source, SETTLEMENT_SEAL_FILE));
    const sealed = parseSettlementBytes(bytes);
    const foreign = settlementBytes({ ...sealed, runId: otherRunId });
    const different = Buffer.concat([bytes, Buffer.from('\n', 'utf8')]);
    await withAttempt(v1, (runDir) => {
      write(runDir, SETTLEMENT_SEAL_FILE, foreign);
      assertConflict(runDir, v1, 'seal');
      write(runDir, SETTLEMENT_SEAL_FILE, bytes);
      write(runDir, 'task.md', 'Task changed after sealing\n');
      assertMissing(runDir, v1, ['verdict', 'status', 'close', 'reply', 'receipt']);
      write(runDir, SETTLEMENT_FILE, foreign);
      assertConflict(runDir, v1, 'receipt');
      write(runDir, SETTLEMENT_FILE, different);
      assertConflict(runDir, v1, 'receipt');
      write(runDir, SETTLEMENT_FILE, bytes);
      assertMissing(runDir, v1, ['verdict', 'status', 'close', 'reply']);
    });
    await withAttempt(v1, (runDir, replayGate) => {
      write(runDir, SETTLEMENT_FILE, bytes);
      assertConflict(runDir, v1, 'receipt');
      assertUnchanged(runDir, replayGate, { outcome: 'refused', reason: 'intent-prefix-conflict', stage: 'receipt' });
    });
  }));

const consoleIntent = buildSettlementIntent({ ...v1, close: { ...close, reply: null } });

test('console replay settles without a reply file', () => withAttempt(consoleIntent, (runDir, gate) => {
  assertMissing(runDir, consoleIntent, ['verdict', 'status', 'close', 'seal', 'receipt']);
  const before = snapshot(runDir);
  assert.deepEqual(repairSettlementUnderGate(runDir, gate, { identityOptions: dead }), {
    outcome: 'settled', proof: 'owner_gone',
  });
  const after = snapshot(runDir);
  assert.equal(Object.hasOwn(after, 'reply.txt'), false);
  assert.deepEqual(after[SETTLEMENT_FILE], after[SETTLEMENT_SEAL_FILE]);
  assert.deepEqual(after[ATTEMPT_OWNER_FILE], before[ATTEMPT_OWNER_FILE]);
  assert.deepEqual(after[SETTLEMENT_INTENT_FILE], before[SETTLEMENT_INTENT_FILE]);
  assertUnchanged(runDir, gate, { outcome: 'already_receipted' });
}));

test('console replay refuses any existing reply without filling earlier stages', () =>
  withAttempt(consoleIntent, (runDir, gate) => {
    write(runDir, 'reply.txt', 'null\n');
    assertConflict(runDir, consoleIntent, 'reply');
    assertUnchanged(runDir, gate, { outcome: 'refused', reason: 'intent-prefix-conflict', stage: 'reply' });
  }));
