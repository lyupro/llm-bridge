/** Pins the OW-098 D9 reply bytes and exit codes for fresh verdicts, saved replies, and worker death. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderReply } from '../../src/home/lib/write-meta.mjs';
import { buildResult, COMPLETED_COMMAND } from '../meta/test-fixtures.mjs';
import { attaching, fixture, order, run, running } from './attach-fixtures.mjs';

const writeMeta = fileURLToPath(new URL('../../src/home/lib/write-meta.mjs', import.meta.url));
const agent = 'codex-build';
const started = '2026-08-04T09:00:00.000Z';
const finished = '2026-08-04T09:01:00.000Z';
const runName = '2026-08-04_090000_async-start';
const capacityFailure = fs.readFileSync(
  new URL('../meta/fixtures/codex-0.160-model-capacity.events.jsonl', import.meta.url), 'utf8',
).trim().split(/\r?\n/).map((line) => JSON.parse(line)).find((event) => event.type === 'turn.failed');

const savedReceipt = 'ATTACH=<run> order-id=order-1 started=2026-08-04T09:00:00.000Z\n'
  + 'This is the answer of the previous run started at 2026-08-04T09:00:00.000Z; no new work was started.\n';
const liveReceipt = 'ATTACH=<run> order-id=order-1 started=2026-08-04T09:00:00.000Z\n'
  + 'Attached to the run already in progress since 2026-08-04T09:00:00.000Z; no new work was started, and this invocation is waiting for its verdict.\n';

const cases = [
  {
    status: 'OK', workerExit: 0, exit: 0, result: buildResult([]), situation: 'result-present',
    fresh: 'OK — done\n'
      + 'Files: 0 changed · worktree untouched\n'
      + 'Verification: npm test — pass\n'
      + 'Flags: none\n'
      + 'Essence: llm-bridge report essence <run> · Report: <run>/report.md · Log: llm-bridge read <run>\n',
    grant: '',
  },
  {
    status: 'FAIL', workerExit: 1, exit: 1, stderr: 'panic: failed before result\n', situation: 'evidence-unknown',
    fresh: 'FAIL — panic: failed before result\n'
      + 'Artifacts: events.jsonl 252 B · stderr.log 28 B · result.json empty or missing · exit=1\n'
      + 'Action: the run left no usable result; read the log and git status before deciding; repeat only through a grant this reply offers or the operator approves, never take over the task yourself (llm-bridge guidance order-next)\n'
      + 'Worktree: no new changes\n'
      + 'Situation: evidence-unknown · silence=unknown · threshold=unconfigured · command=unknown\n'
      + 'Continuation: automatic blocked (recovery-policy-missing, writer-role-not-approved, session-evidence-not-observed, command-evidence-unknown, threshold-unconfigured, process-tree-stop-unverified) · grant blocked (writer-role-not-approved, stop-record-missing, session-evidence-not-observed, process-tree-stop-unverified)\n'
      + 'Treatment: inspect-evidence · diagnostic only, nothing runs it\n'
      + 'Log: llm-bridge read <run>\n',
    grant: 'Ready grant line: continue: 2026-08-04_090000_async-start — panic: failed before result. '
      + 'Ready retry line: retry: 2026-08-04_090000_async-start — panic: failed before result (repeats that pass under order order-1).\n',
  },
  {
    status: 'LIMIT', workerExit: 1, exit: 3, situation: 'limit',
    events: [{ type: 'error', message: 'quota exhausted' }],
    fresh: 'LIMIT — ChatGPT quota exhausted, work not completed\n'
      + 'Signal: quota exhausted\n'
      + 'Action: the ChatGPT quota window is spent; do not retry or resume through this bridge, hand the order to the next executor; for a build, check the Worktree row first\n'
      + 'Worktree: no new changes\n'
      + 'Log: llm-bridge read <run>\n',
    // OW-098 D14: saved LIMIT and UNAVAILABLE replies append a handoff that agrees with Action.
    grant: 'Ready grant line: none after LIMIT: hand this order to the next executor; '
      + 'after quota returns, the orchestrator may commission a new order id continuing from 2026-08-04_090000_async-start.\n',
  },
  {
    status: 'UNAVAILABLE', workerExit: 1, exit: 5, situation: 'unavailable',
    events: [{ type: 'turn.failed', error: {
      message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
    } }],
    fresh: 'UNAVAILABLE — Codex is not available (signed out); hand the task to the next executor, do not retry\n'
      + 'Signal: unexpected status 401 Unauthorized: Missing bearer or basic authentication in header\n'
      + 'Action: Codex is signed out on this host; do not retry this bridge, hand the order to the next executor and ask the operator to run codex login\n'
      + 'Operator check: codex --version; codex login status (sign in with codex login)\n'
      + 'Worktree: no new changes\n'
      + 'Log: llm-bridge read <run>\n',
    grant: 'Ready grant line: none after UNAVAILABLE: hand this order to the next executor; '
      + 'after Codex access returns, the orchestrator may commission a new order id continuing from 2026-08-04_090000_async-start.\n',
  },
  {
    status: 'CAPACITY', workerExit: 1, exit: 6, situation: 'capacity',
    events: [capacityFailure],
    fresh: 'CAPACITY — selected model is at capacity; work not completed\n'
      + 'Signal: Selected model is at capacity. Please try a different model.\n'
      + "Action: wait or change this role's model (/llm-bridge:model), then repeat the same order once with a retry: grant; never resume: this run; a second CAPACITY for the same order goes to the next executor (llm-bridge guidance order-next)\n"
      + 'Worktree: no new changes\n'
      + 'Log: llm-bridge read <run>\n',
    grant: "Ready grant line: none after CAPACITY: wait or change this role's model, "
      + 'then grant retry for 2026-08-04_090000_async-start once under order order-1; a second consecutive overload goes to the next executor.\n',
  },
];

function runFixture(t, files, status = {}) {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const dir = run(runsRoot, runName, running(repo, { agent, started_at: started, ...status }), files);
  return { dir, args: order(runsRoot, repo) };
}

function publish(dir, workerExit) {
  const clock = `const NativeDate = Date;
    const now = NativeDate.parse(${JSON.stringify(finished)});
    globalThis.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };`;
  const child = spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(clock)}`, writeMeta, dir, agent, String(workerExit),
  ], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  assert.ifError(child.error);
  assert.equal(child.signal, null, child.stderr);
  assert.equal(child.stderr, '');
  return child;
}

function portableStdout(stdout, dir) {
  // Substitute the fixture path and its platform-specific report separator, preserving every other byte.
  return stdout.replaceAll(path.join(dir, 'report.md'), '<run>/report.md').replaceAll(dir, '<run>');
}

async function attachment(args, dir) {
  const { code, lines } = await attaching(args);
  return { code, stdout: portableStdout(lines.map((line) => `${line}\n`).join(''), dir) };
}

for (const { status, workerExit, exit, result, situation, events, stderr = '', fresh, grant } of cases) {
  test(`${status} fresh verdict and identical saved-run attach`, async (t) => {
    const { dir, args } = runFixture(t, {
      'events.jsonl': (events ?? [{ type: 'thread.started', thread_id: 'reply-snapshot' }, COMPLETED_COMMAND])
        .map((event) => `${JSON.stringify(event)}\n`).join(''),
      'stderr.log': stderr,
      'state-before.txt': '',
      'state-after.txt': '',
      ...(result === undefined ? {} : { 'result.json': JSON.stringify(result) }),
    });

    const first = publish(dir, workerExit);
    assert.equal(first.status, exit);
    assert.equal(portableStdout(first.stdout, dir), fresh);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    assert.equal(meta.status, status);
    assert.equal(meta.finished_at, finished);
    assert.equal(meta.situation.kind, situation);

    fs.writeFileSync(path.join(dir, 'reply.txt'), first.stdout, 'utf8');
    assert.deepEqual(await attachment(args, dir), { code: exit, stdout: savedReceipt + fresh + grant });
    assert.deepEqual(fs.readdirSync(args.runsRoot), [runName]);
  });
}

function workerDiesBeforeReply(t) {
  // The worker has to be live during candidate selection for attach to observe its death.
  return () => {
    const kill = process.kill;
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid === process.pid && signal === 0) throw Object.assign(new Error('Process gone'), { code: 'ESRCH' });
      return kill.call(process, pid, signal);
    });
  };
}

test('worker death after LIMIT was recorded prints its reason and action without a saved reply', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(finished) });
  const { dir, args } = runFixture(t, {
    heartbeat: '',
    'meta.json': '{"status":"LIMIT","reason":"quota exhausted"}\n',
  }, { state: 'finished' });
  const result = await attachment({ ...args, beforeWait: workerDiesBeforeReply(t) }, dir);
  assert.deepEqual(result, {
    code: 3,
    stdout: liveReceipt + 'LIMIT — quota exhausted\n'
      + 'Action: the ChatGPT quota window is spent; do not retry or resume through this bridge, hand the order to the next executor; for a build, check the Worktree row first\n'
      + 'Run: <run>\n',
  });
});

test('worker death without meta.json records and prints FAIL', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(finished) });
  const { dir, args } = runFixture(t, { heartbeat: '' });
  const result = await attachment({ ...args, beforeWait: workerDiesBeforeReply(t) }, dir);
  assert.deepEqual(result, {
    code: 1,
    stdout: liveReceipt + 'FAIL — run worker process died without recording a verdict\n'
      + 'Action: the run left no usable result; read the log and git status before deciding; repeat only through a grant this reply offers or the operator approves, never take over the task yourself (llm-bridge guidance order-next)\n'
      + 'Log: llm-bridge read <run>\n'
      + 'Any Codex changes remain in the tree — check them with git status\n'
      + 'No recount: the runner cannot finish this verdict later. Inspect <run> and git status by hand before deciding.\n'
      + 'Run: <run>\n',
  });
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  assert.equal(meta.status, 'FAIL');
  assert.equal(meta.finished_at, finished);
});

// Characterized as-is: missing or unreadable status makes attach exit FAIL even when the saved reply says OK.
for (const [name, contents] of [
  ['a missing status', '{}\n'],
  ['malformed JSON', '{"status":'],
]) {
  test(`saved-run attach with ${name} in meta.json`, async (t) => {
    const { dir, args } = runFixture(t, {
      'meta.json': contents,
      'reply.txt': 'OK — already saved\n',
    }, { state: 'finished', status: 'OK' });
    assert.deepEqual(await attachment(args, dir), {
      code: 1,
      stdout: savedReceipt + 'OK — already saved\n'
        + 'Ready grant line: continue: 2026-08-04_090000_async-start — reason not recorded.\n',
    });
  });
}

test('a missing status is rejected when rendering from metadata', (t) => {
  const { dir } = runFixture(t, {});
  assert.throws(() => renderReply(dir, agent, {}), { message: 'unknown run status "undefined"' });
});

test('PENDING in meta.json is rejected by the renderer and saved-run attach', async (t) => {
  const { dir, args } = runFixture(t, {
    'meta.json': '{"status":"PENDING"}\n',
    'reply.txt': 'OK — already saved\n',
  }, { state: 'finished' });
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  assert.throws(() => renderReply(dir, agent, meta), { message: 'unknown run status "PENDING"' });
  await assert.rejects(() => attachment(args, dir), { message: 'unknown run status "PENDING"' });
});
