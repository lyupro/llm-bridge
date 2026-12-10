/** OW-098 D22 keeps legacy abandonment separate from attempt-owner settlement. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readJson } from '../../src/home/lib/meta/paths.mjs';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { line } from '../../src/home/lib/meta/paths.mjs';
import { readAttemptOwner } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { readSettlementIntent } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { markAbandoned } from '../../src/home/lib/meta/run-state.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { sweepAbandonedRuns } from '../../src/home/lib/runner/abandoned-sweep.mjs';
import { tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const startedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const agent = 'codex-build';
const deadStatusPid = 999999999;
const write = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text, 'utf8');
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const snapshot = (dir) => fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name))]);
const ownerOptions = (pid) => ({ pid, processStartedAt: Date.parse(startedAt), now: () => new Date(startedAt) });
const markedName = (slug) => `2026-12-05_193500.rid1_${slug}`;

function makeRun(root, name, extraStatus) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  write(dir, 'status.json', JSON.stringify({
    state: 'running', pid: deadStatusPid, agent, retention: { bytes_freed: 123 }, ...extraStatus,
  }));
  return dir;
}

function markedRun(root, name, extraStatus) {
  const runDir = makeRun(root, markedName(name), { settlement_generation: 1, ...extraStatus });
  publishRunId(runDir, runId);
  write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
    version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g6e', agent,
    registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
    repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
  }));
  return { runDir, runId };
}

async function seedOwner(attempt, pid) {
  const { issued } = await issueAttemptHandoff({ ...attempt, ...ownerOptions(pid) });
  assert.equal(issued, true);
}

test('the sweep preserves legacy bytes and awaits each gated D22 outcome', {
  skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false,
}, (t) => withTempTree('abandoned-sweep-', async (root) => {
  const runsRoot = path.join(root, 'mixed', 'project');
  const legacyRoot = path.join(root, 'legacy', 'project');
  const legacy = makeRun(runsRoot, 'legacy');
  write(legacy, 'state-before.txt', '');
  const repaired = makeRun(runsRoot, 'legacy-repair');
  write(repaired, 'meta.json', `  { "status": "OK", "finished_at": "${finishedAt}" }\r\n`);
  fs.cpSync(runsRoot, legacyRoot, { recursive: true });

  const throwing = markedRun(runsRoot, 'a-throws', { agent: null });
  const busy = markedRun(runsRoot, 'b-busy');
  const live = markedRun(runsRoot, 'c-live');
  const unverified = markedRun(runsRoot, 'd-unverified');
  const repair = markedRun(runsRoot, 'e-repair');
  const dead = markedRun(runsRoot, 'z-dead');
  const done = markedRun(runsRoot, 'z-finished', { state: 'finished' });
  const corrupt = makeRun(runsRoot, markedName('f-integrity'), { settlement_generation: 1 });
  write(dead.runDir, 'state-before.txt', '');
  write(repair.runDir, 'meta.json', '  { "status": "OK" }\r\n');
  await seedOwner(throwing, 121);
  await seedOwner(busy, 122);
  await seedOwner(live, 123);
  await seedOwner(unverified, 124);
  await seedOwner(repair, 125);
  await seedOwner(dead, 126);

  const gate = await tryAttemptGate({ ...busy, role: 'worker' });
  assert.equal(gate.gated, true);
  try {
    const untouched = [throwing.runDir, busy.runDir, live.runDir, unverified.runDir, repair.runDir, corrupt, done.runDir];
    const before = untouched.map(snapshot);
    const identityOptions = {
      kill: t.mock.fn((pid) => {
        if (pid === 121 || pid === 126) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
        assert.ok(pid === 123 || pid === 124, `unexpected owner probe for pid ${pid}`);
      }),
      probe: (pid) => pid === 123 ? Date.parse(startedAt) : null,
    };
    const currentTree = '';
    let legacyChanges;
    let outcome;
    const stdout = t.mock.method(process.stdout, 'write', () => true);
    const realNow = Date.now;
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(finishedAt) });
    // Keep on-disk timestamps deterministic and let a regressed blocking gate reach its deadline.
    const clock = t.mock.method(Date, 'now', realNow);
    const start = performance.now();
    try {
      legacyChanges = markAbandoned(legacyRoot, currentTree);
      outcome = await sweepAbandonedRuns(runsRoot, currentTree, {
        identityOptions,
        gateOptions: { timing: { waitMs: 5_000, retryMs: 100, answerTimeoutMs: 1_000 } },
      });
    } finally {
      clock.mock.restore();
      t.mock.timers.reset();
      stdout.mock.restore();
    }

    assert.ok(performance.now() - start < 4_000, 'busy gate must defer without waiting for release');
    assert.equal(stdout.mock.callCount(), 0, 'only attach can deliver the reply to stdout');
    assert.ok(Object.isFrozen(outcome));
    assert.deepEqual(outcome.changed, [...legacyChanges, { run: markedName('z-dead'), state: 'failed' }]);
    assert.deepEqual(legacyChanges, [{ run: 'legacy', state: 'abandoned' }, { run: 'legacy-repair', state: 'finished' }]);
    assert.deepEqual(snapshot(legacy), snapshot(path.join(legacyRoot, 'legacy')));
    assert.deepEqual(snapshot(repaired), snapshot(path.join(legacyRoot, 'legacy-repair')));
    assert.deepEqual(outcome.unresolved, [
      { run: markedName('a-throws'), outcome: 'unresolved', reason: 'External close requires an agent' },
      { run: markedName('b-busy'), outcome: 'deferred', reason: undefined },
      { run: markedName('c-live'), outcome: 'owner-alive', reason: undefined },
      { run: markedName('d-unverified'), outcome: 'unresolved', reason: 'identity-unverified' },
      { run: markedName('e-repair'), outcome: 'refused', reason: 'close-facts-missing' },
      { run: markedName('f-integrity'), outcome: 'unresolved', reason: 'marker: conflict' },
    ]);
    assert.deepEqual(untouched.map(snapshot), before);
    assert.deepEqual(identityOptions.kill.mock.calls.map(({ arguments: args }) => args),
      [[121, 0], [123, 0], [124, 0], [126, 0]]);
    assert.equal(readAttemptOwner(dead.runDir).value.generation, 2);
    const intent = readSettlementIntent(dead.runDir).value;
    const verdict = readJson(path.join(dead.runDir, 'meta.json'));
    const legacyReason = readJson(path.join(legacy, 'meta.json')).reason;
    assert.equal(verdict.reason, line(legacyReason, 300));
    assert.equal(verdict.agent, agent);
    assert.deepEqual(intent.verdict, verdict);
    assert.equal(readJson(path.join(dead.runDir, 'status.json')).state, intent.statusPatch.state);
    const action = orderDiagnosticMessage('next-action', { variant: 'fail-no-result' });
    assert.equal(read(dead.runDir, 'reply.txt'), `FAIL — ${verdict.reason}\n${action}\nRun: ${dead.runDir}\n`);
    assert.ok(fs.existsSync(path.join(dead.runDir, SETTLEMENT_SEAL_FILE)));
    assert.ok(fs.existsSync(path.join(dead.runDir, SETTLEMENT_FILE)));
  } finally {
    await gate.release();
  }
}));

test('the launcher awaits the sweep under the order claim before branch drift and the pass gate', () => {
  // Plan_60 D4c: a sweep outside the claim could race a worker admitting itself.
  const launcher = fs.readFileSync(new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url), 'utf8');
  const markers = [
    'const claim = await acquireOrderClaim(',
    'if (claim.busy) die(',
    '\n  try {',
    'await sweepAbandonedRuns(projectRunsRoot,',
    'const drift = abandonedBranchDrift(',
    'const gate = await passGate(',
    '\n  } finally {',
    'await claim.release();',
  ];
  let position = -1;
  for (const marker of markers) {
    const next = launcher.indexOf(marker, position + 1);
    assert.ok(next > position, `launcher ordering lost at ${marker}`);
    position = next;
  }
});
