/** Guards OW-098 D29 dual-version reading before the first v2 writer ships. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import {
  SETTLEMENT_INTENT_FILE, settlementIntentBytes,
} from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { INTEGRITY_REJECTED } from '../../src/home/lib/meta/run-settlement-v2.mjs';
import {
  parseSettlementBytes, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, settlementBytes,
} from '../../src/home/lib/meta/run-settlement.mjs';
import { settlementCleanupProtection } from '../../src/home/lib/meta/settlement-protection.mjs';
import { PUBLISH_CONFLICT } from '../../src/home/lib/publish-once.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { closeRunSettlement, sealRunSettlement, settleRun } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { hasPendingIntent, repairSettlementUnderGate } from '../../src/home/lib/runner/settlement-repair.mjs';
import { withTempTree } from '../temp-tree.mjs';

const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const PARENT_ID = '23456789-abcd-4efa-9bcd-23456789abcd';
const STDIN_HASH = 'abcdef0123456789'.repeat(4);
const BODY_HASH = '0123456789abcdef'.repeat(4);
const registration = {
  version: 1, runId: RUN_ID, settlementGeneration: 1, orderId: 'OW-098', phase: '7.5a',
  agent: 'codex-build', registeredAt: '2026-12-09T18:09:00.000Z',
  requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const finishedAt = '2026-12-09T18:10:00.000Z';
const recoveryDecision = { disposition: 'not_applicable', childRunId: null, reason: null };

function factsV1() {
  return {
    version: 1,
    runId: RUN_ID,
    orderId: registration.orderId,
    phase: registration.phase,
    agent: registration.agent,
    repositoryIdentity: registration.repositoryIdentity,
    registeredAt: registration.registeredAt,
    finishedAt,
    lifecycle: 'terminal',
    outcome: 'OK',
    outcomeReason: null,
    endCause: 'completed',
    endCauseReason: null,
    recoveryDecision,
    artifacts: {
      task: { path: null, sha256: null, reason: 'absent' },
      report: { path: null, sha256: null, reason: 'absent' },
    },
    delivery: {
      stdinSha256: null, taskBodySha256: null, bodyIncludedAndWriteCompleted: null,
      resumedFromRunId: null, reason: 'not_captured',
    },
    model: {
      served: null, servedSource: null, servedReason: 'not_reported',
      requested: registration.requestedModel, requestedSource: registration.requestedModelSource,
    },
  };
}

function factsV2() {
  const facts = factsV1();
  return {
    ...facts,
    version: 2,
    delivery: {
      stdinSha256: STDIN_HASH, taskBodySha256: BODY_HASH, bodyIncludedAndWriteCompleted: true,
      resumedFromRunId: PARENT_ID, resumeLinkReason: null, reason: null,
    },
    model: { ...facts.model, served: 'served-test-model', servedSource: 'turn event', servedReason: null },
  };
}

const canonicalBytes = (record) => Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
const noncanonicalBytes = (record) => Buffer.from(` ${JSON.stringify(record)}\r\n`, 'utf8');

test('v2 round-trips canonical bytes and restores the delivery key order when parsing', () => {
  const facts = factsV2();
  const bytes = canonicalBytes(facts);
  assert.deepEqual(settlementBytes(facts), bytes);
  const parsed = parseSettlementBytes(bytes);
  assert.deepEqual(parsed, facts);
  assert.deepEqual(settlementBytes(parsed), bytes);

  const reversedDelivery = Object.fromEntries(Object.entries(facts.delivery).reverse());
  const reordered = parseSettlementBytes(noncanonicalBytes({ ...facts, delivery: reversedDelivery }));
  assert.deepEqual(settlementBytes(reordered), bytes);
});

test('v1 parses and re-encodes to its original bytes through the version dispatcher', () => {
  const bytes = canonicalBytes(factsV1());
  const parsed = parseSettlementBytes(bytes);
  assert.equal(parsed.version, 1);
  assert.deepEqual(settlementBytes(parsed), bytes);
});

for (const [deliveryReason, servedReason] of [['not_captured', 'not_reported'], ['not_attempted', 'not_captured']]) {
  test(`v2 accepts delivery gap ${deliveryReason} and served-model gap ${servedReason}`, () => {
    const facts = factsV2();
    Object.assign(facts.delivery, {
      stdinSha256: null, taskBodySha256: null, bodyIncludedAndWriteCompleted: null,
      resumedFromRunId: null, resumeLinkReason: 'not_proven', reason: deliveryReason,
    });
    Object.assign(facts.model, { served: null, servedSource: null, servedReason, requested: null, requestedSource: null });
    assert.deepEqual(parseSettlementBytes(settlementBytes(facts)), facts);
  });
}

test('v2 accepts observed stdin with partial evidence and an unproven resume link', () => {
  const facts = factsV2();
  Object.assign(facts.delivery, {
    taskBodySha256: null, bodyIncludedAndWriteCompleted: null, resumedFromRunId: null, resumeLinkReason: 'not_proven',
  });
  assert.deepEqual(parseSettlementBytes(settlementBytes(facts)), facts);
});

test('v2 round-trips a rejected send while retaining a proven resume link', () => {
  const facts = factsV2();
  Object.assign(facts.delivery, {
    stdinSha256: null, bodyIncludedAndWriteCompleted: null, reason: INTEGRITY_REJECTED,
  });
  const bytes = settlementBytes(facts);
  assert.equal(JSON.parse(bytes).delivery.reason, 'integrity_rejected');
  assert.deepEqual(parseSettlementBytes(bytes), facts);
});

test('v2 round-trips a rejected resume link while retaining observed stdin', () => {
  const facts = factsV2();
  Object.assign(facts.delivery, { resumedFromRunId: null, resumeLinkReason: INTEGRITY_REJECTED });
  const bytes = settlementBytes(facts);
  assert.equal(JSON.parse(bytes).delivery.resumeLinkReason, 'integrity_rejected');
  assert.deepEqual(parseSettlementBytes(bytes), facts);
});

for (const [field, select] of [
  ['delivery.reason', (facts) => facts.delivery],
  ['artifacts.task.reason', (facts) => facts.artifacts.task],
]) {
  test(`v1 refuses integrity_rejected in ${field} in both encoding and decoding`, () => {
    const facts = factsV1();
    select(facts).reason = 'integrity_rejected';
    const error = { name: 'TypeError', message: new RegExp(`^${RegExp.escape(field)} `) };
    assert.throws(() => settlementBytes(facts), error);
    assert.throws(() => parseSettlementBytes(canonicalBytes(facts)), error);
  });
}

const invalidCases = [
  ['version 3', 'version', (f) => { f.version = 3; }, 'must be 1 or 2$'],
  ['the v1-only shape labeled v2', 'delivery.resumeLinkReason', (f) => {
    Object.assign(f, factsV1(), { version: 2 });
  }, 'is required$'],
  ['an invalid common field', 'lifecycle', (f) => { f.lifecycle = 'running'; }],
  ['an extra delivery key', 'delivery.extra', (f) => { f.delivery.extra = null; }],
  ['a missing delivery key', 'delivery.reason', (f) => { delete f.delivery.reason; }, 'is required$'],
  ['an uppercase stdin hash', 'delivery.stdinSha256', (f) => { f.delivery.stdinSha256 = STDIN_HASH.toUpperCase(); }],
  ['a short body hash', 'delivery.taskBodySha256', (f) => { f.delivery.taskBodySha256 = BODY_HASH.slice(1); }],
  ['false write completion', 'delivery.bodyIncludedAndWriteCompleted', (f) => {
    f.delivery.bodyIncludedAndWriteCompleted = false;
  }],
  ['completion with no stdin hash', 'delivery.bodyIncludedAndWriteCompleted', (f) => {
    Object.assign(f.delivery, { stdinSha256: null, reason: 'not_captured' });
  }],
  ['completion with no body hash', 'delivery.bodyIncludedAndWriteCompleted', (f) => { f.delivery.taskBodySha256 = null; }],
  ['a gap reason with observed stdin', 'delivery.reason', (f) => { f.delivery.reason = 'not_captured'; }],
  ['a rejected send with observed stdin', 'delivery.reason', (f) => { f.delivery.reason = INTEGRITY_REJECTED; }],
  ['no reason with unobserved stdin', 'delivery.reason', (f) => {
    Object.assign(f.delivery, { stdinSha256: null, bodyIncludedAndWriteCompleted: null });
  }],
  ['an unknown delivery gap', 'delivery.reason', (f) => {
    Object.assign(f.delivery, { stdinSha256: null, bodyIncludedAndWriteCompleted: null, reason: 'not_reported' });
  }],
  ['an invalid resume ID', 'delivery.resumedFromRunId', (f) => { f.delivery.resumedFromRunId = 'legacy-v1-parent'; }],
  ['an unknown resume-link reason', 'delivery.resumeLinkReason', (f) => {
    Object.assign(f.delivery, { resumedFromRunId: null, resumeLinkReason: 'not_captured' });
  }],
  ['an unproven link with a resume ID', 'delivery.resumeLinkReason', (f) => { f.delivery.resumeLinkReason = 'not_proven'; }],
  ['a rejected link with a resume ID', 'delivery.resumeLinkReason', (f) => {
    f.delivery.resumeLinkReason = INTEGRITY_REJECTED;
  }],
  ['an extra model key', 'model.extra', (f) => { f.model.extra = null; }],
  ['a missing model key', 'model.servedReason', (f) => { delete f.model.servedReason; }, 'is required$'],
  ['an empty served model', 'model.served', (f) => { f.model.served = ''; }],
  ['a non-string served model', 'model.served', (f) => { f.model.served = true; }],
  ['an empty source with a served model', 'model.servedSource', (f) => { f.model.servedSource = ''; }],
  ['a non-string source with a served model', 'model.servedSource', (f) => { f.model.servedSource = true; }],
  ['a source with no served model', 'model.servedSource', (f) => {
    Object.assign(f.model, { served: null, servedReason: 'not_reported' });
  }],
  ['a reason with a served model', 'model.servedReason', (f) => { f.model.servedReason = 'not_reported'; }],
  ['no reason with no served model', 'model.servedReason', (f) => {
    Object.assign(f.model, { served: null, servedSource: null });
  }],
  ['an unknown served-model gap', 'model.servedReason', (f) => {
    Object.assign(f.model, { served: null, servedSource: null, servedReason: 'not_attempted' });
  }],
  ['a non-string requested model', 'model.requested', (f) => { f.model.requested = true; }],
  ['no source with a requested model', 'model.requestedSource', (f) => { f.model.requestedSource = null; }],
  ['a source with no requested model', 'model.requestedSource', (f) => { f.model.requested = null; }],
];

for (const [label, field, change, expectation = ''] of invalidCases) {
  test(`v2 refuses ${label} in both encoding and decoding`, () => {
    const facts = factsV2();
    change(facts);
    const error = { name: 'TypeError', message: new RegExp(`^${RegExp.escape(field)} ${expectation}`) };
    assert.throws(() => settlementBytes(facts), error);
    assert.throws(() => parseSettlementBytes(canonicalBytes(facts)), error);
  });
}

const write = (dir, name, bytes) => fs.writeFileSync(path.join(dir, name), bytes, 'utf8');
const read = (dir, name) => fs.readFileSync(path.join(dir, name));

function withAttempt(work) {
  return withTempTree('run-settlement-v2-', (root) => {
    const dir = path.join(root, '2026-12-09_180900.rid1_slug');
    fs.mkdirSync(dir);
    publishRunId(dir, RUN_ID);
    write(dir, RUN_REGISTRATION_FILE, runRegistrationBytes(registration));
    write(dir, 'status.json', JSON.stringify({ status: 'OK', [SETTLEMENT_GENERATION_STATUS_KEY]: 1 }));
    return work(dir, { gated: true, runDir: dir, runId: RUN_ID });
  });
}

test('cleanup recognizes a matching v2 seal and receipt as settled', () => withAttempt((dir) => {
  const bytes = noncanonicalBytes(factsV2());
  write(dir, SETTLEMENT_SEAL_FILE, bytes);
  write(dir, SETTLEMENT_FILE, bytes);
  assert.deepEqual(settlementCleanupProtection(dir), { protected: false, reason: 'settled' });
}));

test('the closer replays an existing v2 seal byte for byte', () => withAttempt((dir) => {
  const bytes = noncanonicalBytes(factsV2());
  write(dir, SETTLEMENT_SEAL_FILE, bytes);
  assert.deepEqual(closeRunSettlement(dir), { outcome: 'settled', seal: 'already_sealed', settlement: 'published' });
  assert.deepEqual(read(dir, SETTLEMENT_FILE), bytes);
  assert.deepEqual(read(dir, SETTLEMENT_SEAL_FILE), bytes);
}));

test('the standalone v2 receipt reader recognizes an existing receipt', () => withAttempt((dir) => {
  write(dir, SETTLEMENT_FILE, noncanonicalBytes(factsV2()));
  assert.deepEqual(settleRun(dir), { outcome: 'existing' });
}));

test('repair publishes the original v2 seal bytes and recognizes an identical receipt', () => withAttempt((dir, gate) => {
  const bytes = noncanonicalBytes(factsV2());
  write(dir, SETTLEMENT_SEAL_FILE, bytes);
  assert.deepEqual(repairSettlementUnderGate(dir, gate), { outcome: 'receipted' });
  assert.deepEqual(read(dir, SETTLEMENT_FILE), bytes);
  assert.deepEqual(repairSettlementUnderGate(dir, gate), { outcome: 'already_receipted' });
  assert.deepEqual(read(dir, SETTLEMENT_SEAL_FILE), bytes);
}));

test('cleanup, close and repair detect a v2 receipt that differs from its seal bytes', () => withAttempt((dir, gate) => {
  const facts = factsV2();
  const seal = noncanonicalBytes(facts);
  const receipt = canonicalBytes(facts);
  write(dir, SETTLEMENT_SEAL_FILE, seal);
  write(dir, SETTLEMENT_FILE, receipt);
  assert.deepEqual(settlementCleanupProtection(dir), { protected: true, reason: 'receipt-mismatch' });
  assert.throws(() => settleRun(dir), { code: PUBLISH_CONFLICT });
  assert.deepEqual(repairSettlementUnderGate(dir, gate), { outcome: 'refused', reason: 'receipt-conflict' });
  assert.deepEqual(read(dir, SETTLEMENT_FILE), receipt);
  assert.deepEqual(read(dir, SETTLEMENT_SEAL_FILE), seal);
}));

test('a valid v2 seal resolves a pending settlement intent', () => withAttempt((dir) => {
  write(dir, SETTLEMENT_INTENT_FILE, settlementIntentBytes({
    version: 1, runId: RUN_ID, ownerGeneration: 2,
    verdict: { status: 'FAIL', finished_at: finishedAt, reason: 'worker exited' },
    statusPatch: { state: 'failed', status: 'FAIL', finished_at: finishedAt },
    close: { finishedAt, endCause: 'infrastructure_failure', endCauseReason: null, recoveryDecision, reply: null },
    proof: { kind: 'owner_gone', ownerRole: 'worker', ownerPid: 123, ownerGeneration: 1, identity: 'dead' },
  }));
  assert.equal(hasPendingIntent(dir), true);
  write(dir, SETTLEMENT_SEAL_FILE, noncanonicalBytes(factsV2()));
  assert.equal(hasPendingIntent(dir), false);
}));

test('the first-seal writer validates and publishes canonical v2 facts', () => withAttempt((dir) => {
  const facts = factsV2();
  const invalid = { ...facts, delivery: { ...facts.delivery, reason: 'not_captured' } };
  assert.throws(() => sealRunSettlement(dir, invalid), /delivery\.reason/);
  assert.equal(fs.existsSync(path.join(dir, SETTLEMENT_SEAL_FILE)), false);
  assert.deepEqual(sealRunSettlement(dir, facts), { outcome: 'sealed' });
  assert.deepEqual(read(dir, SETTLEMENT_SEAL_FILE), canonicalBytes(facts));
}));
