/** Guards OW-098 D19 settlement fields and stable v1 bytes. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildSettlementV1, END_CAUSE, GAP_REASON, parseSettlementBytes, RECOVERY_DISPOSITION,
  SETTLEMENT_FILE, SETTLEMENT_VERSION, settlementBytes, validateSettlementV1,
} from '../../src/home/lib/meta/run-settlement.mjs';
import { OUTCOME_REASON } from '../../src/home/lib/meta/run-classification.mjs';
import { RECORDED_STATUS_NAMES } from '../../src/home/lib/runner/recorded-statuses.mjs';

const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const CHILD_ID = '23456789-abcd-4efa-9bcd-23456789abcd';
const ROOT_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const HASH = 'abcdef0123456789'.repeat(4);

function fullFacts() {
  return {
    version: 1,
    runId: RUN_ID,
    orderId: 'OW-098',
    phase: '7.4',
    agent: 'reviewer',
    repositoryIdentity: { version: 1, gitCommonDir: '/repo/.git', rootCommits: [ROOT_COMMIT], reason: null },
    registeredAt: '2026-12-02T09:00:00.000Z',
    finishedAt: '2026-12-02T09:01:00.000Z',
    lifecycle: 'terminal',
    outcome: 'FAIL',
    outcomeReason: null,
    endCause: 'completed',
    endCauseReason: null,
    recoveryDecision: { disposition: 'reserved', childRunId: CHILD_ID, reason: null },
    artifacts: {
      task: { path: 'task.md', sha256: HASH, reason: null },
      report: { path: 'review.json', sha256: HASH, reason: null },
    },
    delivery: {
      stdinSha256: null, taskBodySha256: null, bodyIncludedAndWriteCompleted: null,
      resumedFromRunId: null, reason: 'not_captured',
    },
    model: {
      served: null, servedSource: null, servedReason: 'not_reported',
      requested: 'test-model', requestedSource: 'phase config',
    },
  };
}

const EXPECTED_BYTES = `{
  "version": 1,
  "runId": "12345678-9abc-4def-8abc-123456789abc",
  "orderId": "OW-098",
  "phase": "7.4",
  "agent": "reviewer",
  "repositoryIdentity": {
    "version": 1,
    "gitCommonDir": "/repo/.git",
    "rootCommits": [
      "0123456789abcdef0123456789abcdef01234567"
    ],
    "reason": null
  },
  "registeredAt": "2026-12-02T09:00:00.000Z",
  "finishedAt": "2026-12-02T09:01:00.000Z",
  "lifecycle": "terminal",
  "outcome": "FAIL",
  "outcomeReason": null,
  "endCause": "completed",
  "endCauseReason": null,
  "recoveryDecision": {
    "disposition": "reserved",
    "childRunId": "23456789-abcd-4efa-9bcd-23456789abcd",
    "reason": null
  },
  "artifacts": {
    "task": {
      "path": "task.md",
      "sha256": "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      "reason": null
    },
    "report": {
      "path": "review.json",
      "sha256": "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      "reason": null
    }
  },
  "delivery": {
    "stdinSha256": null,
    "taskBodySha256": null,
    "bodyIncludedAndWriteCompleted": null,
    "resumedFromRunId": null,
    "reason": "not_captured"
  },
  "model": {
    "served": null,
    "servedSource": null,
    "servedReason": "not_reported",
    "requested": "test-model",
    "requestedSource": "phase config"
  }
}
`;

function assertFrozen(record) {
  for (const value of [
    record, record.repositoryIdentity, record.repositoryIdentity.rootCommits, record.recoveryDecision,
    record.artifacts, record.artifacts.task, record.artifacts.report, record.delivery, record.model,
  ]) assert.ok(Object.isFrozen(value));
}

test('builds a frozen snapshot and round-trips the literal v1 bytes', () => {
  const facts = fullFacts();
  const record = buildSettlementV1(facts);
  const bytes = settlementBytes(record);
  const parsed = parseSettlementBytes(bytes);

  assert.equal(SETTLEMENT_FILE, 'settlement.json');
  assert.equal(SETTLEMENT_VERSION, 1);
  assert.equal(validateSettlementV1(record), true);
  assert.deepEqual(record, facts);
  assert.deepEqual(bytes, Buffer.from(EXPECTED_BYTES, 'utf8'));
  assert.deepEqual(parsed, record);
  assert.deepEqual(settlementBytes(parsed), bytes);
  assertFrozen(record);
  assertFrozen(parsed);

  facts.repositoryIdentity.rootCommits.push('new commit');
  facts.recoveryDecision.reason = 'new reason';
  facts.artifacts.task.path = 'changed.md';
  facts.delivery.reason = 'not_attempted';
  facts.model.requested = 'changed-model';
  assert.deepEqual(settlementBytes(record), bytes);
});

function reverseKeys(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, member]) => [key, reverseKeys(member)]));
}

test('validates unordered fields and builds and parses them in canonical order', () => {
  const facts = reverseKeys(fullFacts());
  const inputBytes = Buffer.from(`${JSON.stringify(facts, null, 2)}\n`, 'utf8');
  assert.equal(validateSettlementV1(facts), true);
  assert.deepEqual(settlementBytes(facts), inputBytes);
  assert.deepEqual(settlementBytes(buildSettlementV1(facts)), Buffer.from(EXPECTED_BYTES, 'utf8'));
  assert.deepEqual(settlementBytes(parseSettlementBytes(inputBytes)), Buffer.from(EXPECTED_BYTES, 'utf8'));
});

test('accepts explicit evidence gaps and preserves the repository identity as supplied', () => {
  const facts = fullFacts();
  Object.assign(facts, {
    orderId: null,
    phase: null,
    repositoryIdentity: { version: 1, gitCommonDir: null, rootCommits: null, reason: 'not_a_repository' },
    registeredAt: '2026-12-02T10:00:00+01:00',
    finishedAt: null,
    outcome: null,
    outcomeReason: 'absent',
    endCause: null,
    endCauseReason: 'not_proven',
    recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
    artifacts: {
      task: { path: null, sha256: null, reason: 'absent' },
      report: { path: 'report.md', sha256: null, reason: 'unreadable' },
    },
  });
  Object.assign(facts.model, { servedReason: 'not_captured', requested: null, requestedSource: null });
  assert.deepEqual(buildSettlementV1(facts), facts);

  Object.assign(facts, { endCause: 'pre_start_refusal', endCauseReason: null });
  facts.delivery.reason = 'not_attempted';
  assert.deepEqual(buildSettlementV1(facts), facts);

  for (const disposition of ['refused', 'interrupted']) {
    facts.recoveryDecision = { disposition, childRunId: null, reason: 'recorded reason' };
    assert.deepEqual(buildSettlementV1(facts), facts);
  }
});

test('exports and accepts the frozen vocabularies', () => {
  assert.deepEqual(END_CAUSE, {
    completed: 'completed', deadline_stop: 'deadline_stop', pre_start_refusal: 'pre_start_refusal',
    infrastructure_failure: 'infrastructure_failure', abandoned: 'abandoned', manual_stop: 'manual_stop',
  });
  assert.deepEqual(GAP_REASON, {
    not_captured: 'not_captured', not_attempted: 'not_attempted', not_reported: 'not_reported',
    absent: 'absent', unreadable: 'unreadable', not_proven: 'not_proven',
  });
  assert.deepEqual(RECOVERY_DISPOSITION, {
    not_applicable: 'not_applicable', reserved: 'reserved', refused: 'refused', interrupted: 'interrupted',
  });
  for (const vocabulary of [END_CAUSE, GAP_REASON, RECOVERY_DISPOSITION]) assert.ok(Object.isFrozen(vocabulary));

  const facts = fullFacts();
  for (const outcome of RECORDED_STATUS_NAMES) assert.equal(buildSettlementV1({ ...facts, outcome }).outcome, outcome);
  for (const outcomeReason of Object.values(OUTCOME_REASON)) {
    assert.equal(buildSettlementV1({ ...facts, outcome: null, outcomeReason }).outcomeReason, outcomeReason);
  }
  for (const endCause of Object.values(END_CAUSE)) assert.equal(buildSettlementV1({ ...facts, endCause }).endCause, endCause);
  for (const reason of Object.values(GAP_REASON)) {
    facts.artifacts.task = { path: 'task.md', sha256: null, reason };
    assert.equal(buildSettlementV1(facts).artifacts.task.reason, reason);
  }
});

test('distinguishes malformed JSON from invalid records', () => {
  assert.throws(() => parseSettlementBytes(Buffer.from('{', 'utf8')), {
    name: 'SyntaxError', message: /^cannot parse settlement\.json:/,
  });
  assert.throws(() => parseSettlementBytes(Buffer.from([0x22, 0xff, 0x22])), SyntaxError);
  assert.throws(() => parseSettlementBytes(Buffer.from('null', 'utf8')), { name: 'TypeError', message: /^settlement / });
  assert.throws(() => parseSettlementBytes('{}'), { name: 'TypeError', message: /^buffer / });
});

const invalidCases = [
  ['wrong version', 'version', (f) => { f.version = 3; }],
  ['legacy ID', 'runId', (f) => { f.runId = 'legacy-v1-12345678'; }],
  ['uppercase UUID', 'runId', (f) => { f.runId = RUN_ID.toUpperCase(); }],
  ['non-string order ID', 'orderId', (f) => { f.orderId = 98; }],
  ['non-string phase', 'phase', (f) => { f.phase = false; }],
  ['empty agent', 'agent', (f) => { f.agent = ''; }],
  ['non-string agent', 'agent', (f) => { f.agent = null; }],
  ['non-object identity', 'repositoryIdentity', (f) => { f.repositoryIdentity = []; }],
  ['extra identity key', 'repositoryIdentity.extra', (f) => { f.repositoryIdentity.extra = null; }],
  ['missing identity key', 'repositoryIdentity.rootCommits', (f) => { delete f.repositoryIdentity.rootCommits; }],
  ['identity with neither roots nor a reason', 'repositoryIdentity', (f) => { f.repositoryIdentity.rootCommits = null; }],
  ['null registration time', 'registeredAt', (f) => { f.registeredAt = null; }],
  ['non-ISO registration time', 'registeredAt', (f) => { f.registeredAt = 'December 2, 2026'; }],
  ['impossible finish date', 'finishedAt', (f) => { f.finishedAt = '2026-02-29T09:01:00Z'; }],
  ['nonterminal lifecycle', 'lifecycle', (f) => { f.lifecycle = 'in_flight'; }],
  ['unknown outcome', 'outcome', (f) => { f.outcome = 'PENDING'; }],
  ['outcome with reason', 'outcomeReason', (f) => { f.outcomeReason = 'absent'; }],
  ['null outcome without reason', 'outcomeReason', (f) => { f.outcome = null; }],
  ['null outcome with unknown reason', 'outcomeReason', (f) => { f.outcome = null; f.outcomeReason = 'unknown'; }],
  ['unknown end cause', 'endCause', (f) => { f.endCause = 'unknown'; }],
  ['end cause with reason', 'endCauseReason', (f) => { f.endCauseReason = 'not_proven'; }],
  ['null end cause without reason', 'endCauseReason', (f) => { f.endCause = null; }],
  ['null end cause with wrong reason', 'endCauseReason', (f) => { f.endCause = null; f.endCauseReason = 'absent'; }],
  ['unknown recovery decision', 'recoveryDecision.disposition', (f) => { f.recoveryDecision.disposition = 'unknown'; }],
  ['reservation without child ID', 'recoveryDecision.childRunId', (f) => { f.recoveryDecision.childRunId = null; }],
  ['reservation with legacy child ID', 'recoveryDecision.childRunId', (f) => { f.recoveryDecision.childRunId = 'legacy-v1-child'; }],
  ['child ID on refusal', 'recoveryDecision.childRunId', (f) => {
    f.recoveryDecision.disposition = 'refused';
    f.recoveryDecision.reason = 'busy';
  }],
  ['reservation with reason', 'recoveryDecision.reason', (f) => { f.recoveryDecision.reason = 'busy'; }],
  ['refusal without reason', 'recoveryDecision.reason', (f) => {
    f.recoveryDecision = { disposition: 'refused', childRunId: null, reason: null };
  }],
  ['interruption with non-string reason', 'recoveryDecision.reason', (f) => {
    f.recoveryDecision = { disposition: 'interrupted', childRunId: null, reason: false };
  }],
  ['missing report', 'artifacts.report', (f) => { delete f.artifacts.report; }],
  ['absolute artifact path', 'artifacts.task.path', (f) => { f.artifacts.task.path = '/task.md'; }],
  ['artifact path traversal', 'artifacts.report.path', (f) => { f.artifacts.report.path = '..\\review.json'; }],
  ['drive-relative artifact path', 'artifacts.task.path', (f) => { f.artifacts.task.path = 'C:task.md'; }],
  ['empty artifact path', 'artifacts.task.path', (f) => { f.artifacts.task.path = ''; }],
  ['uppercase hash', 'artifacts.task.sha256', (f) => { f.artifacts.task.sha256 = HASH.toUpperCase(); }],
  ['short hash', 'artifacts.task.sha256', (f) => { f.artifacts.task.sha256 = HASH.slice(1); }],
  ['hash and reason', 'artifacts.task.reason', (f) => { f.artifacts.task.reason = 'not_captured'; }],
  ['neither hash nor reason', 'artifacts.task.reason', (f) => { f.artifacts.task.sha256 = null; }],
  ['unknown gap reason', 'artifacts.task.reason', (f) => { f.artifacts.task = { path: null, sha256: null, reason: 'unknown' }; }],
  ['stdin hash set in v1', 'delivery.stdinSha256', (f) => { f.delivery.stdinSha256 = HASH; }],
  ['body hash set in v1', 'delivery.taskBodySha256', (f) => { f.delivery.taskBodySha256 = HASH; }],
  ['write completion set in v1', 'delivery.bodyIncludedAndWriteCompleted', (f) => { f.delivery.bodyIncludedAndWriteCompleted = false; }],
  ['resume ID set in v1', 'delivery.resumedFromRunId', (f) => { f.delivery.resumedFromRunId = CHILD_ID; }],
  ['wrong delivery gap', 'delivery.reason', (f) => { f.delivery.reason = 'not_reported'; }],
  ['served model set in v1', 'model.served', (f) => { f.model.served = 'some-model'; }],
  ['served source set in v1', 'model.servedSource', (f) => { f.model.servedSource = 'config'; }],
  ['wrong served gap', 'model.servedReason', (f) => { f.model.servedReason = 'not_attempted'; }],
  ['non-string requested model', 'model.requested', (f) => { f.model.requested = false; }],
  ['requested model without source', 'model.requestedSource', (f) => { f.model.requestedSource = null; }],
  ['requested source without model', 'model.requestedSource', (f) => { f.model.requested = null; }],
  ['extra key', 'extra', (f) => { f.extra = null; }],
  ['missing key', 'phase', (f) => { delete f.phase; }],
  ['missing nested key', 'model.served', (f) => { delete f.model.served; }],
  ['extra nested key', 'artifacts.task.extra', (f) => { f.artifacts.task.extra = null; }],
];

for (const [label, field, change] of invalidCases) {
  test(`rejects ${label} and names ${field}`, () => {
    const facts = fullFacts();
    change(facts);
    const error = { name: 'TypeError', message: new RegExp(`^${RegExp.escape(field)} `) };
    assert.throws(() => buildSettlementV1(facts), error);
    assert.throws(() => validateSettlementV1(facts), error);
    assert.throws(() => settlementBytes(facts), error);
    assert.throws(() => parseSettlementBytes(Buffer.from(JSON.stringify(facts), 'utf8')), error);
  });
}
