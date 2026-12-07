/** Guards OW-098 D22's ordered, conflict-safe replay of a partially applied close intent. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE, settlementCloseBytes } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { buildSettlementIntentV1 } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { parseSettlementBytes, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { PUBLISH_CONFLICT } from '../../src/home/lib/publish-once.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { applySettlementIntent } from '../../src/home/lib/runner/settlement-intent-apply.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const finishedAt = '2026-12-05T19:35:01.000Z';
const registration = {
  version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g6c2', agent: 'codex-build',
  registeredAt: '2026-12-05T19:35:00.000Z', requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const intent = buildSettlementIntentV1({
  version: 1, runId, ownerGeneration: 2,
  proof: { kind: 'owner_gone', ownerRole: 'worker', ownerPid: 123, ownerGeneration: 1, identity: 'dead' },
  verdict: { status: 'FAIL', finished_at: finishedAt, reason: 'Clôture', details: { order: 'OW-098' } },
  statusPatch: { state: 'failed', status: 'FAIL', finished_at: finishedAt },
  close: {
    finishedAt, endCause: 'infrastructure_failure', endCauseReason: null,
    recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
    reply: 'FAIL — clôture\nRun: frozen reply',
  },
});
const initialStatus = { state: 'running', settlement_generation: 1, retention: { runs: 1 } };
const finalStatus = { ...initialStatus, ...intent.statusPatch };
const asBytes = (record) => Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
const write = (dir, file, contents) => fs.writeFileSync(path.join(dir, file), contents, 'utf8');
const read = (dir, file) => fs.readFileSync(path.join(dir, file));
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir).map((file) => [file, read(dir, file)]));
const has = (dir, file) => fs.existsSync(path.join(dir, file));

function withAttempt(work, marked = true) {
  return withTempTree('settlement-intent-apply-', (root) => {
    const runDir = path.join(root, 'project', '2026-12-05_193500.rid1_external');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    write(runDir, 'status.json', marked ? asBytes(initialStatus) : '{"state":"running"}\n');
    if (marked) write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes(registration));
    return work(runDir, { gated: true, runDir, runId });
  });
}

test('applies the exact verdict, status patch, close, reply, seal and receipt, then replays', () =>
  withAttempt((runDir, gate) => {
    const result = applySettlementIntent(runDir, gate, intent);
    assert.deepEqual(result, { reply: intent.close.reply, seal: 'sealed', settlement: 'published' });
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(read(runDir, 'meta.json'), asBytes(intent.verdict));
    assert.deepEqual(read(runDir, 'status.json'), asBytes(finalStatus));
    assert.deepEqual(read(runDir, SETTLEMENT_CLOSE_FILE), settlementCloseBytes({ version: 1, runId, ...intent.close }));
    assert.deepEqual(read(runDir, 'reply.txt'), Buffer.from(`${intent.close.reply}\n`, 'utf8'));
    const seal = read(runDir, SETTLEMENT_SEAL_FILE);
    const parsed = parseSettlementBytes(seal);
    assert.deepEqual({
      runId: parsed.runId, orderId: parsed.orderId, finishedAt: parsed.finishedAt, lifecycle: parsed.lifecycle,
      outcome: parsed.outcome, endCause: parsed.endCause, recoveryDecision: parsed.recoveryDecision,
    }, {
      runId, orderId: registration.orderId, finishedAt, lifecycle: 'terminal', outcome: 'FAIL',
      endCause: intent.close.endCause, recoveryDecision: intent.close.recoveryDecision,
    });
    assert.deepEqual(read(runDir, SETTLEMENT_FILE), seal);

    const before = snapshot(runDir);
    assert.deepEqual(applySettlementIntent(runDir, gate, intent), {
      reply: intent.close.reply, seal: 'already_sealed', settlement: 'existing',
    });
    assert.deepEqual(snapshot(runDir), before);
  }));

test('a console intent settles and replays without publishing a reply file', () => withAttempt((runDir, gate) => {
  const consoleIntent = buildSettlementIntentV1({ ...intent, close: { ...intent.close, reply: null } });
  assert.deepEqual(applySettlementIntent(runDir, gate, consoleIntent), {
    reply: null, seal: 'sealed', settlement: 'published',
  });
  assert.equal(has(runDir, 'reply.txt'), false);
  assert.deepEqual(read(runDir, SETTLEMENT_FILE), read(runDir, SETTLEMENT_SEAL_FILE));
  assert.deepEqual(applySettlementIntent(runDir, gate, consoleIntent), {
    reply: null, seal: 'already_sealed', settlement: 'existing',
  });
  assert.equal(has(runDir, 'reply.txt'), false);

  write(runDir, 'reply.txt', 'Unexpected reply\n');
  const before = snapshot(runDir);
  assert.throws(() => applySettlementIntent(runDir, gate, consoleIntent), { stage: 'reply', code: PUBLISH_CONFLICT });
  assert.deepEqual(snapshot(runDir), before);
}));

test('replay preserves differently formatted but equal verdict and status evidence', () => withAttempt((runDir, gate) => {
  const meta = `\ufeff${JSON.stringify({ details: intent.verdict.details, ...intent.verdict })}\r\n`;
  const status = `${JSON.stringify(finalStatus)}\r\n`;
  write(runDir, 'meta.json', meta);
  write(runDir, 'status.json', status);
  applySettlementIntent(runDir, gate, intent);
  assert.deepEqual(read(runDir, 'meta.json'), Buffer.from(meta, 'utf8'));
  assert.deepEqual(read(runDir, 'status.json'), Buffer.from(status, 'utf8'));
}));

for (const [label, stage, file, contents, later] of [
  ['different verdict', 'verdict', 'meta.json', '{"status":"OK"}\n', [SETTLEMENT_CLOSE_FILE, 'reply.txt', SETTLEMENT_SEAL_FILE]],
  ['malformed verdict', 'verdict', 'meta.json', '{', [SETTLEMENT_CLOSE_FILE, 'reply.txt', SETTLEMENT_SEAL_FILE]],
  ['different terminal status', 'status', 'status.json', asBytes({ ...finalStatus, status: 'OK' }),
    [SETTLEMENT_CLOSE_FILE, 'reply.txt', SETTLEMENT_SEAL_FILE]],
  ['different close', 'close', SETTLEMENT_CLOSE_FILE,
    settlementCloseBytes({ version: 1, runId, ...intent.close, reply: 'other close' }), ['reply.txt', SETTLEMENT_SEAL_FILE]],
  ['different reply', 'reply', 'reply.txt', 'different reply\n', [SETTLEMENT_SEAL_FILE]],
]) {
  test(`a ${label} stops at ${stage} and preserves the existing record`, () => withAttempt((runDir, gate) => {
    write(runDir, file, contents);
    const witness = read(runDir, file);
    const status = read(runDir, 'status.json');
    assert.throws(() => applySettlementIntent(runDir, gate, intent), { stage, code: PUBLISH_CONFLICT });
    assert.deepEqual(read(runDir, file), witness);
    assert.deepEqual(read(runDir, 'status.json'), ['verdict', 'status'].includes(stage) ? status : asBytes(finalStatus));
    if (stage !== 'verdict') assert.deepEqual(read(runDir, 'meta.json'), asBytes(intent.verdict));
    for (const laterFile of [...later, SETTLEMENT_FILE]) assert.equal(has(runDir, laterFile), false, laterFile);
  }));
}

test('an unreadable verdict is a conflict before status changes', () => withAttempt((runDir, gate) => {
  fs.mkdirSync(path.join(runDir, 'meta.json'));
  assert.throws(() => applySettlementIntent(runDir, gate, intent), { stage: 'verdict', code: PUBLISH_CONFLICT });
  assert.equal(fs.statSync(path.join(runDir, 'meta.json')).isDirectory(), true);
  assert.deepEqual(read(runDir, 'status.json'), asBytes(initialStatus));
  for (const file of [SETTLEMENT_CLOSE_FILE, 'reply.txt', SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE]) {
    assert.equal(has(runDir, file), false, file);
  }
}));

test('a different receipt conflicts with the first seal and is preserved', () => withAttempt((runDir, gate) => {
  applySettlementIntent(runDir, gate, intent);
  const seal = read(runDir, SETTLEMENT_SEAL_FILE);
  const witness = Buffer.concat([seal, Buffer.from('\n', 'utf8')]);
  write(runDir, SETTLEMENT_FILE, witness);
  const before = snapshot(runDir);
  assert.throws(() => applySettlementIntent(runDir, gate, intent), { stage: 'seal', code: PUBLISH_CONFLICT });
  assert.deepEqual(snapshot(runDir), before);
}));

test('an unheld gate or a foreign intent is refused before any write', () => withAttempt((runDir, gate) => {
  const before = snapshot(runDir);
  assert.throws(() => applySettlementIntent(runDir, { ...gate, gated: false }, intent), {
    stage: 'gate', code: 'EATTEMPTGATE',
  });
  assert.throws(() => applySettlementIntent(runDir, gate, { ...intent, runId: 'da23cedd-6587-4a43-9957-a7fe233ddb09' }), {
    stage: 'run-id', message: /intent\.runId/,
  });
  assert.deepEqual(snapshot(runDir), before);
}));

test('an unmarked attempt is refused before any write', () => withAttempt((runDir, gate) => {
  const before = snapshot(runDir);
  assert.throws(() => applySettlementIntent(runDir, gate, intent), { stage: 'registration' });
  assert.deepEqual(snapshot(runDir), before);
}, false));
