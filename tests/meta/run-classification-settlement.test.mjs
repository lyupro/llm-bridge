/** Exercises closure evidence precedence for settlement-enabled attempts under OW-098 D19 and D35. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LEGACY_RUN_ID_PREFIX, RUN_ID_READER_REASON, RUN_ID_SOURCE } from '../../src/home/lib/meta/run-attempt-id.mjs';
import {
  classifyLegacyRun, classifyRunAttempt, SETTLEMENT_MARKER_GENERATION,
} from '../../src/home/lib/meta/run-classification.mjs';
import { buildSettlementV1 } from '../../src/home/lib/meta/run-settlement.mjs';
import { IDENTITY_REASON, REPOSITORY_IDENTITY_VERSION } from '../../src/home/lib/runner/repository-identity.mjs';

const RUN_ID = '12345678-abcd-4efa-9bcd-12345678abcd';
const OTHER_RUN_ID = '23456789-abcd-4efa-9bcd-23456789abcd';
const present = (value) => ({ kind: 'present', value });
const absent = { kind: 'absent' };
const unreadable = { kind: 'unreadable' };
const invalid = { kind: 'invalid' };
const recordedId = { runId: RUN_ID, source: RUN_ID_SOURCE.RECORDED, reason: null };
const legacyId = { runId: LEGACY_RUN_ID_PREFIX + 'a'.repeat(64), source: RUN_ID_SOURCE.LEGACY, reason: null };
const missingId = { runId: null, source: null, reason: RUN_ID_READER_REASON.MISSING };
const finishedStatus = present({ state: 'finished', status: 'OK' });
const runningStatus = present({ state: 'running' });
const runningLiveness = { state: 'running' };
const finishedMeta = present({ status: 'OK', finished_at: '2026-12-02T09:01:00Z' });

function settled(overrides = {}) {
  return present(buildSettlementV1({
    version: 1,
    runId: RUN_ID,
    orderId: 'OW-098',
    phase: '7.4',
    agent: 'reviewer',
    repositoryIdentity: {
      version: REPOSITORY_IDENTITY_VERSION,
      gitCommonDir: null,
      rootCommits: null,
      reason: IDENTITY_REASON.PROBE_FAILED,
    },
    registeredAt: '2026-12-02T09:00:00Z',
    finishedAt: finishedMeta.value.finished_at,
    lifecycle: 'terminal',
    outcome: 'FAIL',
    outcomeReason: null,
    endCause: 'completed',
    endCauseReason: null,
    recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
    artifacts: {
      task: { path: null, sha256: null, reason: 'absent' },
      report: { path: null, sha256: null, reason: 'absent' },
    },
    delivery: {
      stdinSha256: null, taskBodySha256: null, bodyIncludedAndWriteCompleted: null,
      resumedFromRunId: null, reason: 'not_captured',
    },
    model: {
      served: null, servedSource: null, servedReason: 'not_reported', requested: null, requestedSource: null,
    },
    ...overrides,
  }));
}

const settlementFact = settled();
const otherSettlementFact = settled({ runId: OTHER_RUN_ID });
const legacyCases = [
  ['finished attempt with a recorded run ID', recordedId, finishedStatus, null],
  ['running attempt with a legacy run ID', legacyId, runningStatus, runningLiveness],
];

for (const [label, runIdFact, statusFact, liveness] of legacyCases) {
  test(`absent marker uses legacy classification for a ${label}`, () => {
    const legacyFacts = { statusFact, metaFact: finishedMeta, liveness };
    const result = classifyRunAttempt({
      ...legacyFacts, markerFact: absent, runIdFact, settlementFact: otherSettlementFact,
    });
    assert.deepEqual(result, classifyLegacyRun(legacyFacts));
    assert.ok(Object.isFrozen(result));
  });
}

const markedFacts = {
  markerFact: present(SETTLEMENT_MARKER_GENERATION),
  runIdFact: recordedId,
  settlementFact,
  statusFact: finishedStatus,
  metaFact: finishedMeta,
  liveness: runningLiveness,
};

test('exports settlement marker generation 1', () => {
  assert.equal(SETTLEMENT_MARKER_GENERATION, 1);
});

const markedCases = [
  // Label, fact overrides, lifecycle, outcome reason, outcome, end cause.
  ['unreadable marker takes precedence over a settlement for another run ID',
    { markerFact: unreadable, settlementFact: otherSettlementFact }, 'indeterminate', 'unreadable'],
  ['invalid marker takes precedence over a settlement for another run ID',
    { markerFact: invalid, settlementFact: otherSettlementFact }, 'indeterminate', 'invalid'],
  ['conflicting marker takes precedence over a settlement for another run ID',
    { markerFact: { kind: 'conflict' }, settlementFact: otherSettlementFact }, 'indeterminate', 'conflict'],
  ['unsupported marker generation takes precedence over a legacy run ID',
    { markerFact: present(2), runIdFact: legacyId }, 'indeterminate', 'unrecognized'],
  ['legacy run ID takes precedence over an invalid settlement',
    { runIdFact: legacyId, settlementFact: invalid }, 'indeterminate', 'conflict'],
  ['missing run ID takes precedence over an unreadable settlement',
    { runIdFact: missingId, settlementFact: unreadable }, 'indeterminate', 'conflict'],
  ['matching settlement takes precedence over live ownership and legacy records', {},
    'terminal', null, 'FAIL', 'completed'],
  ['matching settlement with a null outcome preserves its reason and end cause',
    { settlementFact: settled({ outcome: null, outcomeReason: 'absent', endCause: 'manual_stop' }) },
    'terminal', 'absent', null, 'manual_stop'],
  ['matching settlement takes precedence over an absent marker', { markerFact: absent },
    'terminal', null, 'FAIL', 'completed'],
  ['matching settlement takes precedence over an unreadable marker', { markerFact: unreadable },
    'terminal', null, 'FAIL', 'completed'],
  ['matching settlement takes precedence over an invalid marker', { markerFact: invalid },
    'terminal', null, 'FAIL', 'completed'],
  ['matching settlement takes precedence over a conflicting marker', { markerFact: { kind: 'conflict' } },
    'terminal', null, 'FAIL', 'completed'],
  ['matching settlement takes precedence over an unsupported marker generation', { markerFact: present(2) },
    'terminal', null, 'FAIL', 'completed'],
  ['settlement for another run ID', { settlementFact: otherSettlementFact }, 'indeterminate', 'conflict'],
  ['matching settlement with a legacy run ID source',
    { runIdFact: { ...recordedId, source: RUN_ID_SOURCE.LEGACY } }, 'indeterminate', 'conflict'],
  ['unreadable settlement despite live ownership', { settlementFact: unreadable }, 'indeterminate', 'unreadable'],
  ['invalid settlement despite live ownership', { settlementFact: invalid }, 'indeterminate', 'invalid'],
  ['absent settlement with live ownership', { settlementFact: absent }, 'in_flight', 'not_terminal'],
  ['absent settlement despite finished status and valid meta', { settlementFact: absent, liveness: null },
    'indeterminate', 'closure_unproven'],
];

for (const [label, facts, lifecycle, outcomeReason, outcome = null, endCause = null] of markedCases) {
  test(label, () => {
    const result = classifyRunAttempt({ ...markedFacts, ...facts });
    assert.deepEqual(result, { evidence: 'settlement', lifecycle, outcome, outcomeReason, endCause });
    assert.ok(Object.isFrozen(result));
  });
}
