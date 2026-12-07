/** OW-098 D22 keeps dead marked attempts attached while the closer settles their verdict. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readJson } from '../../src/home/lib/meta/paths.mjs';
import { readAttemptOwner } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE, settlementCloseBytes } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_INTENT_FILE, readSettlementIntent } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { attach } from '../../src/home/lib/runner/attach.mjs';
import { tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { closeMarkedAttemptExternally } from '../../src/home/lib/runner/external-close.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { attaching, deadPid, fixture, order, run, running } from './attach-fixtures.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const name = '2026-12-05_193500.rid1_async-start';
const write = (dir, file, body) => fs.writeFileSync(path.join(dir, file), body, 'utf8');
const read = (dir, file) => fs.readFileSync(path.join(dir, file));
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir).map((file) => [file, read(dir, file)]));
const terminal = ['meta.json', SETTLEMENT_INTENT_FILE, SETTLEMENT_CLOSE_FILE, 'reply.txt', SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE];

function markedRun(t, pid = deadPid()) {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const status = running(repo, { pid, settlement_generation: 1 });
  const runDir = run(runsRoot, name, status);
  publishRunId(runDir, runId);
  write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
    version: 1, runId, settlementGeneration: 1, orderId: status.order_id, phase: 'build', agent: status.agent,
    registeredAt: status.started_at, requestedModel: 'test-model', requestedModelSource: 'family',
    repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
  }));
  return { runDir, runId, status, args: order(runsRoot, repo) };
}

async function seedOwner(attempt, pid = attempt.status.pid) {
  const result = await issueAttemptHandoff({ runDir: attempt.runDir, runId, pid, processStartedAt: performance.timeOrigin });
  assert.equal(result.issued, true);
  return result.generation;
}

async function holdGate(t, { runDir }) {
  const gate = await tryAttemptGate({ runDir, runId, role: 'closer' });
  assert.equal(gate.gated, true);
  t.after(() => gate.release());
  return gate;
}

function assertClosed(runDir, lines) {
  for (const file of terminal) assert.ok(fs.existsSync(path.join(runDir, file)), file);
  const { value: intent } = readSettlementIntent(runDir);
  assert.deepEqual(read(runDir, 'reply.txt'), Buffer.from(`${intent.close.reply}\n`, 'utf8'));
  assert.equal(readJson(path.join(runDir, 'meta.json')).status, 'FAIL');
  assert.equal(readJson(path.join(runDir, 'status.json')).state, 'failed');
  assert.deepEqual(lines.filter((line) => line.startsWith('FAIL —')), [intent.close.reply]);
  return intent.close.reply;
}

test('attach closes a dead marked worker once and a repeat serves the same saved reply', async (t) => {
  const attempt = markedRun(t);
  const generation = await seedOwner(attempt);
  const first = await attaching(attempt.args);
  assert.equal(first.code, EXIT.FAIL);
  const reply = assertClosed(attempt.runDir, first.lines);
  assert.deepEqual(first.lines, [reply]);
  assert.match(reply, /^FAIL — run worker process died without recording a verdict/);
  assert.ok(reply.includes(`Log: llm-bridge read ${attempt.runDir}`));
  assert.match(reply, /Any Codex changes remain in the tree — check them with git status/);
  assert.match(reply, /No recount:/);
  assert.equal(readAttemptOwner(attempt.runDir).value.generation, generation + 1);

  const published = snapshot(attempt.runDir);
  const second = await attaching(attempt.args);
  assert.equal(second.code, EXIT.FAIL);
  assert.match(second.lines[0], /^ATTACH/);
  assert.deepEqual(second.lines.filter((line) => line.startsWith('FAIL —')), first.lines);
  assert.deepEqual(snapshot(attempt.runDir), published);
});

test('a newer dead marked attempt is selected ahead of an older cached reply', async (t) => {
  const attempt = markedRun(t);
  await seedOwner(attempt);
  run(attempt.args.runsRoot, '2026-12-05_193459_async-start', {
    ...attempt.status, settlement_generation: undefined,
  }, { 'reply.txt': 'OK — older pass\n', 'meta.json': '{"status":"OK"}\n' });
  const { code, lines } = await attaching(attempt.args);
  assert.equal(code, EXIT.FAIL);
  assertClosed(attempt.runDir, lines);
  assert.ok(lines.every((line) => !line.includes('older pass')));
});

for (const holder of ['busy gate', 'live owner']) {
  test(`noWait is pending for a marked attempt with a ${holder}`, async (t) => {
    const attempt = markedRun(t);
    if (holder === 'busy gate') {
      await seedOwner(attempt);
      await holdGate(t, attempt);
    } else {
      await seedOwner(attempt, process.pid);
    }
    const before = snapshot(attempt.runDir);
    const beforeWait = t.mock.fn();
    const { code, lines } = await attaching({ ...attempt.args, noWait: true, beforeWait });
    assert.equal(code, EXIT.PENDING);
    assert.match(lines[0], /^ATTACH/);
    assert.match(lines[1], /^Run is still in progress; elapsed /);
    assert.equal(beforeWait.mock.callCount(), 0);
    assert.deepEqual(snapshot(attempt.runDir), before);
  });
}

test('a busy gate releases the order claim once and closes after the gate frees', { timeout: 5000 }, async (t) => {
  const attempt = markedRun(t);
  await seedOwner(attempt);
  const gate = await holdGate(t, attempt);
  const before = snapshot(attempt.runDir);
  let release;
  const beforeWait = t.mock.fn(() => {
    assert.deepEqual(snapshot(attempt.runDir), before);
    // Keep the gate held through the first retry at 500 ms.
    release = new Promise((resolve) => setTimeout(resolve, 750)).then(() => gate.release());
  });
  const { code, lines } = await attaching({ ...attempt.args, beforeWait });
  await release;
  assert.equal(beforeWait.mock.callCount(), 1);
  assert.equal(code, EXIT.FAIL);
  assertClosed(attempt.runDir, lines);
});

test('a waiting attach reports the recorded verdict and missing close facts', { timeout: 5000 }, async (t) => {
  const attempt = markedRun(t);
  await seedOwner(attempt, process.pid);
  const beforeWait = t.mock.fn(() => {
    write(attempt.runDir, 'meta.json', '{"status":"OK"}\n');
    write(attempt.runDir, 'reply.txt', 'OK — worker reply\n');
  });
  const { code, lines } = await attaching({ ...attempt.args, beforeWait });
  assert.equal(beforeWait.mock.callCount(), 1);
  assert.equal(code, EXIT.OK);
  assert.deepEqual(lines.filter((line) => line.startsWith('OK —')), [
    `OK — verdict recorded, worker process response not saved\nRun: ${attempt.runDir}`,
  ]);
  assert.match(lines.at(-1), /settlement incomplete \(close facts missing\)/);
  assert.deepEqual(read(attempt.runDir, 'reply.txt'), Buffer.from('OK — worker reply\n', 'utf8'));
  assert.equal(fs.existsSync(path.join(attempt.runDir, SETTLEMENT_INTENT_FILE)), false);
});

test('an unresolved marked close reports the reason without publishing a verdict', async (t) => {
  const attempt = markedRun(t);
  const before = snapshot(attempt.runDir);
  const { code, lines } = await attaching(attempt.args);
  assert.equal(code, EXIT.FAIL);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /owner-absent.*nothing was written.*repeat is safe/i);
  assert.ok(lines[0].includes(`${attempt.runDir} —`));
  assert.ok(lines[0].endsWith(`Log: llm-bridge read ${attempt.runDir}`));
  assert.deepEqual(snapshot(attempt.runDir), before);
});

test('repair refuses a close with missing or incomplete verdict facts and preserves the records', async (t) => {
  const attempt = markedRun(t);
  await seedOwner(attempt);
  write(attempt.runDir, SETTLEMENT_CLOSE_FILE, settlementCloseBytes({
    version: 1, runId, finishedAt: '2026-12-05T19:35:01.000Z', endCause: 'infrastructure_failure',
    endCauseReason: null, recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
    reply: 'FAIL — incomplete close',
  }));
  const before = snapshot(attempt.runDir);
  const incomplete = await attaching(attempt.args);
  assert.equal(incomplete.code, EXIT.FAIL);
  assert.equal(incomplete.lines.length, 1);
  assert.match(incomplete.lines[0], /repair refused \(verdict-invalid\)/);
  assert.ok(incomplete.lines[0].endsWith(`Log: llm-bridge read ${attempt.runDir}`));
  assert.deepEqual(snapshot(attempt.runDir), before);

  // The verdict can arrive between the first death check and a retry under the gate.
  const gate = await holdGate(t, attempt);
  let recorded;
  const answer = await attaching({ ...attempt.args, beforeWait: async () => {
    write(attempt.runDir, 'meta.json', '{"status":"LIMIT","reason":"already recorded"}\n');
    recorded = snapshot(attempt.runDir);
    await gate.release();
  } });
  assert.equal(answer.code, EXIT.FAIL);
  assert.match(answer.lines.at(-1), /repair refused \(verdict-invalid\)/);
  assert.deepEqual(snapshot(attempt.runDir), recorded);
  assert.deepEqual(await attaching(attempt.args), { code: EXIT.FAIL, lines: [answer.lines.at(-1)] });
});

async function interruptAfterReply(t, { runDir, status }) {
  const link = fs.linkSync;
  const interrupted = t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to === path.join(runDir, 'reply.txt')) throw new Error('interrupted after publishing reply');
  });
  const frozen = await closeMarkedAttemptExternally(runDir, {
    agent: status.agent, reason: 'frozen reply', action: 'fail-no-result', extraLines: ['Original close'], pid: deadPid(),
  });
  interrupted.mock.restore();
  assert.deepEqual(frozen, { outcome: 'unresolved', reason: 'apply-reply' });
  const partial = snapshot(runDir);
  assert.ok(partial[SETTLEMENT_INTENT_FILE]);
  assert.ok(partial['reply.txt']);
  assert.equal(partial[SETTLEMENT_FILE], undefined);
  return partial;
}

test('a saved reply is pending until interrupted external settlement can replay it', async (t) => {
  const attempt = markedRun(t);
  await seedOwner(attempt);
  const partial = await interruptAfterReply(t, attempt);
  const gate = await holdGate(t, attempt);
  const pending = await attaching({ ...attempt.args, noWait: true });
  assert.equal(pending.code, EXIT.PENDING);
  assert.ok(pending.lines.every((line) => !line.includes('frozen reply')));
  assert.deepEqual(snapshot(attempt.runDir), partial);
  await gate.release();

  const replay = await attaching(attempt.args);
  assert.equal(replay.code, EXIT.FAIL);
  const reply = assertClosed(attempt.runDir, replay.lines);
  assert.deepEqual(replay.lines, [reply]);
  assert.match(reply, /^FAIL — frozen reply/);
  for (const [file, bytes] of Object.entries(partial)) assert.deepEqual(read(attempt.runDir, file), bytes, file);
});

test('a reply appearing during the worker wait still goes through replay before delivery', async (t) => {
  const attempt = markedRun(t, process.pid);
  await seedOwner(attempt, deadPid());
  const beforeWait = t.mock.fn(() => interruptAfterReply(t, attempt));
  const { code, lines } = await attaching({ ...attempt.args, beforeWait });
  assert.equal(code, EXIT.FAIL);
  assert.equal(beforeWait.mock.callCount(), 1);
  assert.match(assertClosed(attempt.runDir, lines), /^FAIL — frozen reply/);
});

test('a delivery failure still returns the settled FAIL', async (t) => {
  const attempt = markedRun(t);
  await seedOwner(attempt);
  const deliver = t.mock.method(console, 'log', () => { throw new Error('broken output'); });
  assert.equal(await attach(attempt.args), EXIT.FAIL);
  assert.equal(deliver.mock.callCount(), 1);
  assertClosed(attempt.runDir, deliver.mock.calls[0].arguments);
});
