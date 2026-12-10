/** Guards OW-098 D22's gate binding and one-time intent publication. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  readSettlementIntent, SETTLEMENT_INTENT_FILE, settlementIntentBytes,
} from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { PUBLISH_CONFLICT } from '../../src/home/lib/publish-once.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { publishSettlementIntent } from '../../src/home/lib/runner/settlement-intent.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const otherRunId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const finishedAt = '2026-12-05T18:20:00.000Z';
const intent = {
  version: 1,
  runId,
  ownerGeneration: 2,
  proof: { kind: 'owner_gone', ownerRole: 'worker', ownerPid: 123, ownerGeneration: 1, identity: 'dead' },
  verdict: { status: 'FAIL', finished_at: finishedAt, reason: 'owner gone' },
  statusPatch: { state: 'abandoned', status: 'FAIL', finished_at: finishedAt },
  close: {
    finishedAt, endCause: 'abandoned', endCauseReason: null,
    recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
    reply: 'FAIL — owner gone',
  },
};

const ownerStopIntent = {
  ...intent,
  version: 2,
  proof: {
    kind: 'owner_stop_observed', requestId: 'e3c2a8c1-f14e-4be6-b805-1fa290b82453',
    ownerRole: 'worker', ownerPid: 123, ownerProcessStartedAt: Date.parse('2026-12-05T18:00:00.000Z'),
    ownerGeneration: 2, acceptedAt: '2026-12-05T18:19:59.000Z',
    kill: { method: 'signal', status: 0, error: null },
    childExit: { code: null, signal: 'SIGTERM', observedAt: finishedAt },
  },
  verdict: { status: 'FAIL', finished_at: finishedAt },
  statusPatch: { ...intent.statusPatch, state: 'failed' },
  close: { ...intent.close, endCause: null, endCauseReason: 'not_proven', reply: null },
};

function withAttempt(work) {
  return withTempTree('settlement-intent-writer-', (root) => {
    const runDir = path.join(root, 'project', '2026-12-05_182000.rid1_slug');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    return work(runDir, { gated: true, runDir, runId });
  });
}

test('an absent, unheld or mismatched gate cannot publish an intent', () => withAttempt((runDir, gate) => {
  for (const [candidate, message] of [
    [undefined, /held attempt gate/],
    [{ ...gate, gated: false }, /held attempt gate/],
    [{ ...gate, runDir: path.dirname(runDir) }, /gate directory/],
    [{ ...gate, runId: otherRunId }, /gate run ID/],
  ]) {
    assert.throws(() => publishSettlementIntent(runDir, candidate, intent), { code: 'EATTEMPTGATE', message });
    assert.deepEqual(fs.readdirSync(runDir), [RUN_ID_FILE]);
  }
}));

test('a foreign run ID or invalid proof cannot publish an intent', () => withAttempt((runDir, gate) => {
  assert.throws(() => publishSettlementIntent(runDir, gate, { ...intent, runId: otherRunId }), /intent\.runId/);
  const unverified = { ...intent, proof: { ...intent.proof, identity: 'unverified' } };
  assert.throws(() => publishSettlementIntent(runDir, gate, unverified), /proof\.identity/);
  assert.deepEqual(fs.readdirSync(runDir), [RUN_ID_FILE]);
}));

test('publishes the first intent, accepts identical bytes and preserves them after a conflict', () =>
  withAttempt((runDir, gate) => {
    const file = path.join(runDir, SETTLEMENT_INTENT_FILE);
    const firstBytes = settlementIntentBytes(intent);
    assert.deepEqual(publishSettlementIntent(runDir, gate, intent), { outcome: 'published' });
    assert.deepEqual(readSettlementIntent(runDir), { kind: 'present', value: intent, bytes: firstBytes });
    assert.deepEqual(publishSettlementIntent(runDir, gate, structuredClone(intent)), { outcome: 'existing' });

    const second = { ...intent, close: { ...intent.close, reply: 'different reply' } };
    assert.throws(() => publishSettlementIntent(runDir, gate, second), { code: PUBLISH_CONFLICT });
    assert.deepEqual(fs.readFileSync(file), firstBytes);
  }));

test('publishes a v2 intent once and reads back the original bytes', () => withAttempt((runDir, gate) => {
  const bytes = settlementIntentBytes(ownerStopIntent);
  assert.deepEqual(publishSettlementIntent(runDir, gate, ownerStopIntent), { outcome: 'published' });
  assert.deepEqual(readSettlementIntent(runDir), { kind: 'present', value: ownerStopIntent, bytes });
  assert.deepEqual(publishSettlementIntent(runDir, gate, structuredClone(ownerStopIntent)), { outcome: 'existing' });
}));

test('a foreign v2 run ID cannot publish an intent', () => withAttempt((runDir, gate) => {
  assert.throws(() => publishSettlementIntent(runDir, gate, { ...ownerStopIntent, runId: otherRunId }), /intent\.runId/);
  assert.deepEqual(fs.readdirSync(runDir), [RUN_ID_FILE]);
}));

test('a different v2 intent conflicts and preserves the first bytes', () => withAttempt((runDir, gate) => {
  const file = path.join(runDir, SETTLEMENT_INTENT_FILE);
  const firstBytes = settlementIntentBytes(ownerStopIntent);
  assert.deepEqual(publishSettlementIntent(runDir, gate, ownerStopIntent), { outcome: 'published' });

  const second = { ...ownerStopIntent, close: { ...ownerStopIntent.close, reply: 'different reply' } };
  assert.throws(() => publishSettlementIntent(runDir, gate, second), { code: PUBLISH_CONFLICT });
  assert.deepEqual(fs.readFileSync(file), firstBytes);
}));
