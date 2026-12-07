/** Verifies OW-098 7.4h repair discovery and attach's recorded answer through a closer double. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_INTENT_FILE } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { readyGrantLines } from '../../src/home/lib/runner/continuation.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { DEAD_PID } from '../meta/test-fixtures.mjs';
import { attaching, fixture, order, run, running } from './attach-fixtures.mjs';

const name = '2026-12-07_132500.rid1_async-start';
const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const reply = 'Recorded reply — résumé ✓\nSecond line';
const reason = 'recorded verdict';
const verdicts = [['OK', EXIT.OK], ['FAIL', EXIT.FAIL]];
const candidates = [
  ['seal-only', SETTLEMENT_SEAL_FILE], ['intent', SETTLEMENT_INTENT_FILE],
  ['close', SETTLEMENT_CLOSE_FILE], ['verdict-only', 'meta.json'],
];

const write = (dir, file, body) => fs.writeFileSync(path.join(dir, file), body, 'utf8');
const verdict = (status) => JSON.stringify({ status, reason });
const attachLine = ({ runDir, status }) => `ATTACH=${runDir} order-id=order-1 started=${status.started_at}`;
const waitingLines = (attempt) => [
  attachLine(attempt),
  `Attached to the run already in progress since ${attempt.status.started_at}; no new work was started, and this invocation is waiting for its verdict.`,
];
const pendingLines = (attempt) => [
  attachLine(attempt),
  `Run is still in progress; elapsed 10s.\n${orderDiagnosticMessage('next-action', { variant: 'pending' })}`,
];
const savedLines = (attempt, text = reply) => [
  attachLine(attempt),
  `This is the answer of the previous run started at ${attempt.status.started_at}; no new work was started.`,
  text,
];
const log = (dir) => `Log: llm-bridge read ${dir}`;
const unresolved = (dir, detail) =>
  `${dir} — close unresolved (${detail}). Nothing was written by attach. A repeat is safe. ${log(dir)}`;
const consoleVerdict = (status, dir) => [
  `${status} — ${reason}`,
  ...(status === 'FAIL' ? [orderDiagnosticMessage('next-action', { variant: 'fail-no-result' })] : []),
  `Run: ${dir}`,
].join('\n');

function attempt(t, { files = {}, live = false, marked = true } = {}) {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const status = running(repo, {
    pid: live ? process.pid : DEAD_PID,
    ...(marked ? { settlement_generation: 1 } : {}),
  });
  const runDir = run(runsRoot, name, status, files);
  if (marked) {
    publishRunId(runDir, runId);
    write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
      version: 1, runId, settlementGeneration: 1, orderId: status.order_id, phase: 'build', agent: status.agent,
      registeredAt: status.started_at, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }));
  }
  return { runDir, status, args: order(runsRoot, repo) };
}

for (const [kind, file] of candidates) {
  test(`initial ${kind} discovery sends a saved reply through the closer`, async (t) => {
    const files = { 'reply.txt': `${reply}\n`, 'meta.json': verdict('OK') };
    if (file !== 'meta.json') files[file] = 'repair evidence';
    const f = attempt(t, { files });
    const closer = t.mock.fn(() => ({ outcome: 'settled' }));
    assert.deepEqual(await attaching({ ...f.args, closer }), { code: EXIT.OK, lines: [reply] });
    assert.equal(closer.mock.callCount(), 1);
    assert.equal(closer.mock.calls[0].arguments[0], f.runDir);
  });
}

test('discovery after the worker wait reaches the closer before delivering the reply', async (t) => {
  const f = attempt(t, { live: true });
  const beforeWait = t.mock.fn(() => {
    write(f.runDir, SETTLEMENT_CLOSE_FILE, 'late close');
    write(f.runDir, 'meta.json', verdict('OK'));
    write(f.runDir, 'reply.txt', `${reply}\n`);
  });
  const closer = t.mock.fn(() => {
    assert.equal(beforeWait.mock.callCount(), 1);
    return { outcome: 'settled' };
  });
  assert.deepEqual(await attaching({ ...f.args, beforeWait, closer }), {
    code: EXIT.OK, lines: [...waitingLines(f), reply],
  });
  assert.equal(closer.mock.callCount(), 1);
});

for (const [label, files, marked] of [
  ['a marked receipt takes precedence over unfinished artifacts', {
    'meta.json': verdict('OK'), [SETTLEMENT_FILE]: 'receipt', [SETTLEMENT_SEAL_FILE]: 'seal',
    [SETTLEMENT_INTENT_FILE]: 'intent',
  }, true],
  ['an unmarked folder ignores repair artifacts', {
    'meta.json': verdict('OK'), [SETTLEMENT_INTENT_FILE]: 'intent',
  }, false],
]) {
  test(label, async (t) => {
    const f = attempt(t, { marked, files: { ...files, 'reply.txt': `${reply}\n` } });
    const closer = () => assert.fail('cached reply should bypass the closer');
    assert.deepEqual(await attaching({ ...f.args, closer }), { code: EXIT.OK, lines: savedLines(f) });
  });
}

test('a saved reply with no repair artifacts keeps its cached answer', async (t) => {
  const f = attempt(t, { files: { 'reply.txt': `${reply}\n` } });
  const closer = () => assert.fail('cached reply should bypass the closer');
  assert.deepEqual(await attaching({ ...f.args, closer }), {
    code: EXIT.FAIL, lines: [...savedLines(f), readyGrantLines(f.args.runsRoot, [name])],
  });
});

test('a marked run with no repair artifacts keeps its live pending answer', async (t) => {
  const f = attempt(t, { live: true });
  t.mock.method(Date, 'now', () => Date.parse(f.status.started_at) + 10_000);
  const closer = () => assert.fail('a live run without repair artifacts should bypass the closer');
  assert.deepEqual(await attaching({ ...f.args, closer, noWait: true }), {
    code: EXIT.PENDING, lines: pendingLines(f),
  });
});

for (const outcome of ['settled', 'receipted', 'already_receipted']) {
  for (const [status, code] of verdicts) {
    for (const withReply of [true, false]) {
      test(`${outcome} returns the recorded ${status} ${withReply ? 'reply' : 'console verdict'}`, async (t) => {
        const f = attempt(t, { files: { [SETTLEMENT_CLOSE_FILE]: 'close' } });
        const closer = t.mock.fn((dir) => {
          write(dir, 'meta.json', verdict(status));
          if (withReply) write(dir, 'reply.txt', `${reply}\n`);
          return { outcome };
        });
        assert.deepEqual(await attaching({ ...f.args, closer }), {
          code, lines: [withReply ? reply : consoleVerdict(status, f.runDir)],
        });
        assert.equal(closer.mock.callCount(), 1);
      });
    }
  }
}

test('settled follows the newly recorded successor and prints each reply once', async (t) => {
  const f = attempt(t, { files: { [SETTLEMENT_CLOSE_FILE]: 'close' } });
  const child = '2026-12-07_132600_automatic';
  const childStatus = running(f.args.repo, {
    state: 'finished', started_at: '2026-12-07T13:26:00.000Z', resumed_from: name,
    recovery: { automatic: true, attempt: 2, parent: name },
  });
  const childReply = 'OK — continuation completed';
  const childDir = run(f.args.runsRoot, child, childStatus, {
    'meta.json': verdict('OK'), 'reply.txt': `${childReply}\n`,
  });
  const closer = t.mock.fn((dir) => {
    write(dir, 'status.json', JSON.stringify({
      ...f.status, state: 'finished', recovery: { automatic: true, child },
    }));
    write(dir, 'meta.json', verdict('FAIL'));
    write(dir, 'reply.txt', `${reply}\n`);
    return { outcome: 'settled', proof: 'owner_gone' };
  });
  assert.deepEqual(await attaching({ ...f.args, closer }), {
    code: EXIT.OK,
    lines: [
      reply, `CONTINUED=${childDir} from=${name}`,
      "The run above stopped and was continued automatically in the same Codex thread; the verdict below is the continuation's.",
      ...savedLines({ runDir: childDir, status: childStatus }, childReply),
    ],
  });
  assert.equal(closer.mock.callCount(), 1);
});

for (const [status, code] of verdicts) {
  test(`missing close facts leave the ${status} verdict standing`, async (t) => {
    const f = attempt(t, { files: { 'meta.json': verdict(status), 'reply.txt': `${reply}\n` } });
    const closer = () => ({ outcome: 'refused', reason: 'close-facts-missing' });
    assert.deepEqual(await attaching({ ...f.args, closer }), {
      code,
      lines: [
        consoleVerdict(status, f.runDir),
        `${f.runDir} — settlement incomplete (close facts missing); the recorded verdict above stands. ${log(f.runDir)}`,
      ],
    });
  });
}

for (const [result, message] of [
  [{ outcome: 'deferred', reason: 'writer-unverified' }, (dir) => unresolved(dir, 'writer-unverified')],
  [{ outcome: 'refused', reason: 'seal-invalid' }, refusal('seal-invalid')],
  [{ outcome: 'refused', reason: 'intent-prefix-conflict', stage: 'reply' }, refusal('intent-prefix-conflict at reply')],
  [{ outcome: 'none' }, (dir) => unresolved(dir, 'none')],
  [{ outcome: 'unsealed' }, (dir) => unresolved(dir, 'unsealed')],
  [{ outcome: 'unresolved', reason: 'owner-absent' }, (dir) => unresolved(dir, 'owner-absent')],
  [{ outcome: 'repair', reason: 'close-present' }, (dir) => `${dir} — close is incomplete and left for repair. ${log(dir)}`],
]) {
  const label = [result.outcome, result.reason].filter(Boolean).join(' ');
  test(`${label} returns its failure diagnostic without polling`, async (t) => {
    const f = attempt(t, { files: { [SETTLEMENT_CLOSE_FILE]: 'close' } });
    const beforeWait = () => assert.fail('a failure diagnostic should be immediate');
    assert.deepEqual(await attaching({ ...f.args, closer: () => result, beforeWait }), {
      code: EXIT.FAIL, lines: [message(f.runDir)],
    });
  });
}

function refusal(detail) {
  return (dir) => `${dir} — repair refused (${detail}). Nothing was written by attach. ${log(dir)}`;
}

test('none answers a reply that appeared while the closer was running', async (t) => {
  const f = attempt(t, { files: { [SETTLEMENT_CLOSE_FILE]: 'close' } });
  const closer = (dir) => {
    write(dir, 'meta.json', verdict('OK'));
    write(dir, 'reply.txt', `${reply}\n`);
    return { outcome: 'none' };
  };
  assert.deepEqual(await attaching({ ...f.args, closer }), { code: EXIT.OK, lines: [reply] });
});

test('legacy closed lets the closer deliver the reply once and returns FAIL', async (t) => {
  const f = attempt(t);
  const closer = (dir, { deliverReply }) => {
    write(dir, 'reply.txt', `${reply}\n`);
    deliverReply(reply);
    return { outcome: 'closed' };
  };
  assert.deepEqual(await attaching({ ...f.args, closer }), { code: EXIT.FAIL, lines: [reply] });
});

const writerAlive = { outcome: 'deferred', reason: 'writer-alive' };
for (const result of [writerAlive, { outcome: 'owner-alive' }, { outcome: 'deferred' }]) {
  test(`${result.reason ?? result.outcome} with noWait returns pending without releasing the order claim`, async (t) => {
    const f = attempt(t, { files: { [SETTLEMENT_SEAL_FILE]: 'seal', 'reply.txt': `${reply}\n` } });
    t.mock.method(Date, 'now', () => Date.parse(f.status.started_at) + 10_000);
    const beforeWait = t.mock.fn();
    const closer = t.mock.fn(() => result);
    assert.deepEqual(await attaching({ ...f.args, closer, beforeWait, noWait: true }), {
      code: EXIT.PENDING, lines: pendingLines(f),
    });
    assert.equal(beforeWait.mock.callCount(), 0);
    assert.equal(closer.mock.callCount(), 1);
  });
}

for (const [label, file, closeCalls] of [
  ['still repairing after the reply appears', SETTLEMENT_CLOSE_FILE, 3],
  ['already receipted when the reply appears', SETTLEMENT_FILE, 1],
]) {
  test(`a live writer releases the order claim before polling when ${label}`, async (t) => {
    const f = attempt(t);
    const beforeWait = t.mock.fn(() => {
      assert.equal(closer.mock.callCount(), 1);
      write(f.runDir, file, 'published during the wait');
      write(f.runDir, 'meta.json', verdict('OK'));
      write(f.runDir, 'reply.txt', `${reply}\n`);
    });
    let attempts = 0;
    const closer = t.mock.fn(() => {
      assert.equal(beforeWait.mock.callCount(), attempts === 0 ? 0 : 1);
      attempts += 1;
      return attempts < 3 ? writerAlive : { outcome: 'settled' };
    });
    assert.deepEqual(await attaching({ ...f.args, closer, beforeWait }), {
      code: EXIT.OK, lines: [...waitingLines(f), reply],
    });
    assert.equal(beforeWait.mock.callCount(), 1);
    assert.equal(closer.mock.callCount(), closeCalls);
  });
}
