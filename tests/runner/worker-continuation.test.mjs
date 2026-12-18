/** Plan_80 E17/O5e: two worker attempts without starting Codex or spending quota. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempTree } from '../temp-tree.mjs';
import { worker } from '../../src/home/lib/runner/worker.mjs';
import { closeWorkerAttempt } from '../../src/home/lib/runner/run-attempt-close.mjs';
import { setWorkerDir, getRun } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { AGENTS, exitCodeFor, renderReply } from '../../src/home/lib/write-meta.mjs';
import { runRegistrationBytes, RUN_REGISTRATION_FILE } from '../../src/home/lib/meta/run-registration-record.mjs';
import { publishReadOnlyReport } from '../../src/home/lib/meta/report-publication.mjs';
import { SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { writeStatus } from '../../src/home/lib/meta/run-state.mjs';
import { abortedPreStart } from '../../src/home/lib/meta/pre-start.mjs';
import { stop } from '../../cli/stop.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';

const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const json = (dir, name) => JSON.parse(read(dir, name));
const writeJson = (dir, name, value) => fs.writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir).map((name) =>
  [name, fs.readFileSync(path.join(dir, name))]));
const PARENT_ID = '12345678-9abc-4def-8abc-123456789abc';
const CHILD_ID = '23456789-abcd-4efa-9bcd-23456789abcd';
const PARENT_FINISH = '2026-10-17T00:01:00.000Z';
const CHILD_FINISH = '2026-10-17T00:03:00.000Z';
const NO_RECOVERY = { disposition: 'not_applicable', childRunId: null, reason: null };
const RESERVED = { disposition: 'reserved', childRunId: CHILD_ID, reason: null };
function register(dir, runId, cfg, marked) {
  publishRunId(dir, runId);
  if (!marked) return;
  writeStatus(dir, { settlement_generation: 1 });
  fs.writeFileSync(path.join(dir, RUN_REGISTRATION_FILE), runRegistrationBytes({
    version: 1, runId, settlementGeneration: 1, orderId: cfg.order_id, phase: '7.4e7',
    agent: cfg.agent, registeredAt: '2026-10-17T00:00:00.000Z',
    requestedModel: 'test-model', requestedModelSource: 'family',
    repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
  }));
}

function fixture({ allowed = false, parentStatus = 'LIMIT', childStatus = 'OK',
  refusal = null, parentRefusal = null, childRefusal = null, beforeChildAdmission = () => {},
  parentTrigger = 'exit', childTrigger = 'exit', marked = [], beforeClose = () => {} } = {}) {
  const root = makeTempTree('worker-continuation-');
  const parentName = marked.length ? '2026-10-17_000000.rid1_parent' : 'parent';
  const childName = marked.length ? '2026-10-17_000200.rid1_child' : 'child';
  const parentDir = path.join(root, parentName);
  const childDir = path.join(root, childName);
  const cfg = {
    agent: 'codex-scout', repo: path.join(root, 'parent-repo'), args: ['exec', '--parent'],
    codex: { executable: path.join(root, 'checked codex.cmd'), version_line: 'codex-cli 0.100.0' },
    budget_minutes: 3, order_id: 'parent-order', is_git_repo: false,
    silence_policy: { threshold_ms: null }, recovery_policy: { watchdog: { arming: 'off' } },
  };
  const order = { ...cfg, args: ['exec', 'resume', 'fixture-thread'],
    repo: path.join(root, 'child-repo'), budget_minutes: 2, order_id: 'child-order' };
  fs.mkdirSync(parentDir);
  writeJson(parentDir, 'worker.json', cfg);
  writeStatus(parentDir, { state: 'running', agent: cfg.agent, repo: cfg.repo });
  if (marked.length) register(parentDir, PARENT_ID, cfg, marked.includes('parent'));
  fs.writeFileSync(path.join(parentDir, 'task.md'), 'parent frozen task\n');
  writeJson(parentDir, AGENTS[cfg.agent].result, { report_markdown: 'parent report' });
  const calls = [];
  const runs = [];
  const exits = [];
  const records = [];
  const closes = [];
  const metas = new Map();
  const metaBytes = new Map();
  const sentinel = new Error('worker exit');
  const deps = {
    prepareChildHandoff: async () => ({ marked: false }),
    async admitWorker({ runDir, orderId }) {
      calls.push(`admit:${path.basename(runDir)}`);
      assert.equal(orderId, runDir === parentDir ? cfg.order_id : order.order_id);
      assert.deepEqual(getRun(), { dir: runDir, agent: cfg.agent });
      if (runDir === parentDir && parentRefusal) return { admitted: false, reason: parentRefusal, holder: null };
      if (runDir === childDir) {
        // A12/A15 pre-mortem: the parent's pointer and reply must precede child admission.
        assert.equal(json(parentDir, 'status.json').recovery.child, childName);
        assert.equal(read(parentDir, 'reply.txt'), `${renderReply(parentDir, cfg.agent, metas.get(parentDir))}\n`);
        assert.deepEqual(records, [parentDir]);
        assert.equal(fs.existsSync(path.join(childDir, 'reply.txt')), false);
        calls.push('parent-reply-visible');
        await beforeChildAdmission({ parentDir, childDir });
        if (childRefusal) return { admitted: false, reason: childRefusal };
      }
      return { admitted: true };
    },
    async runCodex(args, task, eventsPath, budget, options) {
      const runDir = path.dirname(eventsPath);
      calls.push(`run:${path.basename(runDir)}`);
      runs.push({ args, task, eventsPath, budget, options });
      assert.equal(fs.existsSync(path.join(runDir, 'meta.json')), false);
      const child = runDir === childDir;
      assert.deepEqual(options.codex, (child ? order : cfg).codex);
      const trigger = child ? childTrigger : parentTrigger;
      return { exit: 1, stoppedOnDeadline: trigger === 'deadline',
        stop: trigger === null ? undefined : { trigger,
          stopped_at: child ? '2026-10-17T00:02:30.000Z' : '2026-10-17T00:00:30.000Z' },
        elapsedMs: 17, stdioDrained: true };
    },
    collect(runDir, agent, exit, { writeUnattestedScoutReport }) {
      calls.push(`collect:${path.basename(runDir)}`);
      assert.equal(agent, cfg.agent);
      assert.equal(exit, 1);
      const status = json(runDir, 'status.json');
      assert.equal(status.stopped_on_deadline, (runDir === childDir ? childTrigger : parentTrigger) === 'deadline');
      assert.equal(Object.hasOwn(status, 'stopped_by_silence'), false);
      assert.equal(status.elapsed_ms, 17);
      assert.equal(status.stdio_drained, true);
      const child = runDir === childDir;
      const meta = {
        agent, status: child ? childStatus : parentStatus, reason: 'fixture verdict',
        finished_at: child ? CHILD_FINISH : PARENT_FINISH, result_ok: false,
        resumed_from: child ? parentName : null, tokens: null, tokens_reported: false,
        continuation_eligibility: { automatic: { allowed: child ? false : allowed,
          reasons: child ? ['recovery-attempt-spent'] : [] } },
      };
      if (meta.status === 'OK') publishReadOnlyReport({ runDir, agent, result: json(runDir, AGENTS[agent].result) });
      else writeUnattestedScoutReport(runDir, agent); // OW-142 D2 preserves failed scout extraction.
      writeJson(runDir, 'meta.json', meta);
      writeStatus(runDir, { state: 'finished', status: meta.status, finished_at: meta.finished_at });
      metas.set(runDir, meta);
      metaBytes.set(runDir, read(runDir, 'meta.json'));
      return { meta, reply: child ? 'child collected reply' : 'parent collected reply' };
    },
    reserveRecoveryChild({ parentDir: dir, meta }) {
      calls.push('reserve');
      assert.equal(dir, parentDir);
      assert.equal(meta, metas.get(parentDir));
      assert.equal(json(parentDir, 'status.json').state, 'finished');
      assert.equal(fs.existsSync(path.join(parentDir, 'reply.txt')), false);
      if (refusal) return { reserved: false, reason: refusal, details: {} };
      fs.mkdirSync(childDir);
      writeStatus(childDir, { state: 'running', resumed_from: parentName,
        recovery: { automatic: true, attempt: 2, parent: parentName } });
      if (marked.length) register(childDir, CHILD_ID, order, marked.includes('child'));
      fs.writeFileSync(path.join(childDir, 'task.md'), 'child frozen task\n');
      writeJson(childDir, 'worker.json', order);
      writeJson(childDir, AGENTS[cfg.agent].result, { report_markdown: 'child report' });
      writeStatus(parentDir, { recovery: { child: childName, automatic: true,
        child_run_id: CHILD_ID, reserved_at: '2026-10-17T00:02:00.000Z' } });
      return { reserved: true, childDir, childRunId: CHILD_ID, order };
    },
    closeWorkerAttempt(runDir, input) {
      assert.equal(getRun().dir, runDir);
      beforeClose(runDir);
      const result = closeWorkerAttempt(runDir, input);
      closes.push({ runDir, observations: input.observations, result, callIndex: calls.length });
    },
    commitRunRecord({ runDir }) {
      calls.push(`commit:${path.basename(runDir)}`);
      assert.equal(fs.existsSync(path.join(runDir, 'reply.txt')), true);
      records.push(runDir);
    },
    exit(code) {
      calls.push('exit');
      exits.push(code);
      throw sentinel;
    },
  };
  return { parentDir, childDir, cfg, order, calls, runs, exits, records, metas, metaBytes, closes,
    async execute() {
      setWorkerDir(parentDir);
      await assert.rejects(worker(parentDir, deps), (error) => error === sentinel);
      assert.equal(exits.length, 1);
    } };
}

function assertCloses(f, ...attempts) {
  assert.equal(f.closes.length, attempts.length);
  for (const [index, [runDir, endCause, recoveryDecision]] of attempts.entries()) {
    const close = f.closes[index];
    assert.equal(close.runDir, runDir);
    assert.deepEqual(close.observations, { finishedAt: json(runDir, 'meta.json').finished_at, endCause, recoveryDecision });
    assert.equal(f.calls[close.callIndex], `commit:${path.basename(runDir)}`);
    assert.equal(f.records[index], runDir);
  }
  assert.equal(f.records.length, attempts.length);
}

for (const status of ['OK', 'FAIL', 'LIMIT', 'UNAVAILABLE']) {
  test(`automatic recovery not allowed: one pass and the ${status} exit`, async () => {
    const f = fixture({ parentStatus: status });
    await f.execute();
    assert.equal(f.runs.length, 1);
    assert.equal(f.calls.includes('reserve'), false);
    assert.equal(read(f.parentDir, 'reply.txt'), 'parent collected reply\n');
    assert.deepEqual(f.exits, [exitCodeFor(status)]);
    assert.deepEqual(f.records, [f.parentDir]);
    assert.equal(read(f.parentDir, 'report.md'), 'parent report\n');
    assert.deepEqual(f.runs[0].args, f.cfg.args);
    assert.deepEqual(f.runs[0].task, Buffer.from('parent frozen task\n'));
    assert.equal(f.runs[0].budget, f.cfg.budget_minutes);
    assert.equal(f.runs[0].options.cwd, f.cfg.repo);
    assert.ok(f.runs[0].options.watchdog);
    assertCloses(f, [f.parentDir, 'completed', NO_RECOVERY]);
  });
}

for (const allowed of [undefined, null, 'true', 1]) {
  test(`automatic eligibility must be exactly true (${String(allowed)})`, async () => {
    const f = fixture({ allowed });
    await f.execute();
    assert.equal(f.runs.length, 1);
    assert.equal(f.calls.includes('reserve'), false);
  });
}

for (const childStatus of ['OK', 'FAIL', 'LIMIT', 'UNAVAILABLE']) {
  test(`reserved child runs once and determines the ${childStatus} exit`, async () => {
    const f = fixture({ allowed: true, childStatus });
    await f.execute();
    assert.equal(f.runs.length, 2);
    assert.deepEqual(f.calls, ['admit:parent', 'run:parent', 'collect:parent', 'reserve',
      'commit:parent', 'admit:child', 'parent-reply-visible', 'run:child', 'collect:child', 'commit:child', 'exit']);
    assert.deepEqual(f.runs[1].args, f.order.args);
    assert.equal(f.runs[1].options.cwd, f.order.repo);
    assert.ok(f.runs[1].options.watchdog);
    assert.equal(f.runs[1].budget, f.order.budget_minutes);
    assert.deepEqual(f.runs[1].task, Buffer.from('child frozen task\n'));
    assert.equal(f.runs[1].eventsPath, path.join(f.childDir, 'events.jsonl'));
    assert.equal(read(f.parentDir, 'reply.txt'), `${renderReply(f.parentDir, f.cfg.agent, f.metas.get(f.parentDir))}\n`);
    assert.equal(read(f.childDir, 'reply.txt'), 'child collected reply\n');
    assert.equal(read(f.childDir, 'report.md'), 'child report\n');
    assert.equal(read(f.parentDir, 'meta.json'), f.metaBytes.get(f.parentDir));
    assert.deepEqual(f.exits, [exitCodeFor(childStatus)]);
    assert.deepEqual(f.records, [f.parentDir, f.childDir]);
    assert.deepEqual(f.metas.get(f.childDir).continuation_eligibility.automatic,
      { allowed: false, reasons: ['recovery-attempt-spent'] });
    assert.equal(f.calls.filter((call) => call === 'reserve').length, 1);
    assertCloses(f, [f.parentDir, 'completed', RESERVED], [f.childDir, 'completed', NO_RECOVERY]);
  });
}

test('reservation refusal records housekeeping without changing the verdict bytes', async () => {
  const f = fixture({ allowed: true, refusal: 'thread-not-fresh', beforeClose(dir) {
    assert.equal(json(dir, 'status.json').recovery_refused.reason, 'thread-not-fresh');
  } });
  const before = Date.now();
  await f.execute();
  assert.equal(f.runs.length, 1);
  const status = json(f.parentDir, 'status.json');
  assert.equal(status.recovery_refused.reason, 'thread-not-fresh');
  const at = Date.parse(status.recovery_refused.at);
  assert.ok(at >= before && at <= Date.now());
  assert.equal(new Date(at).toISOString(), status.recovery_refused.at);
  assert.equal(status.state, 'finished');
  assert.equal(Object.hasOwn(status, 'recovery'), false);
  assert.equal(read(f.parentDir, 'meta.json'), f.metaBytes.get(f.parentDir));
  assert.equal(read(f.parentDir, 'reply.txt'), 'parent collected reply\n');
  assert.deepEqual(f.exits, [exitCodeFor('LIMIT')]);
  assert.deepEqual(f.records, [f.parentDir]);
  assertCloses(f, [f.parentDir, 'completed', { disposition: 'refused', childRunId: null, reason: 'thread-not-fresh' }]);
});

for (const reason of ['claim-timeout', 'run-closed']) {
  test(`child admission ${reason} stays aborted before start (A15 pre-mortem 3)`, async () => {
    const f = fixture({ allowed: true, childRefusal: reason });
    await f.execute();
    assert.equal(f.runs.length, 1);
    assert.equal(json(f.childDir, 'status.json').state, 'aborted_pre_start');
    assert.equal(abortedPreStart(f.childDir), true);
    assert.equal(json(f.childDir, 'meta.json').reason, `automatic continuation was not admitted: ${reason}`);
    assert.match(read(f.childDir, 'reply.txt'), /Codex was not started; quota was not spent/);
    const rows = read(f.childDir, 'reply.txt').trimEnd().split('\n');
    const action = orderDiagnosticMessage('next-action', { variant: 'fail-no-result' });
    assert.equal(rows[1], action);
    assert.deepEqual(rows.filter((row) => row.startsWith('Action:')), [action]);

    assert.equal(read(f.parentDir, 'meta.json'), f.metaBytes.get(f.parentDir));
    assert.equal(read(f.parentDir, 'reply.txt'), `${renderReply(f.parentDir, f.cfg.agent, f.metas.get(f.parentDir))}\n`);
    assert.deepEqual(f.exits, [exitCodeFor('FAIL')]);
    assert.deepEqual(f.records, [f.parentDir, f.childDir]);
    assert.equal(f.calls.filter((call) => call === 'reserve').length, 1);
    assertCloses(f, [f.parentDir, 'completed', RESERVED], [f.childDir, 'pre_start_refusal', NO_RECOVERY]);
  });
}

test('a worker refused by a busy order claim records the run-in-progress action', async () => {
  const f = fixture({ parentRefusal: 'claim-timeout' });
  await f.execute();
  const rows = read(f.parentDir, 'reply.txt').trimEnd().split('\n');
  const action = orderDiagnosticMessage('next-action', { variant: 'run-in-progress' });
  assert.equal(rows[0], 'FAIL — run worker was not admitted: the order claim stayed busy');
  assert.equal(rows[1], action);
  assert.deepEqual(rows.filter((row) => row.startsWith('Action:')), [action]);
  assert.match(rows[2], /^Claim held by /);
  assert.equal(rows[3], 'Codex was not started; quota was not spent');
  assert.equal(rows.at(-1), 'Run: ' + f.parentDir);
  assert.equal(json(f.parentDir, 'status.json').state, 'failed');
  assert.equal(json(f.parentDir, 'meta.json').status, 'FAIL');
  assert.equal(f.runs.length, 0);
  assert.deepEqual(f.exits, [exitCodeFor('FAIL')]);
  assert.deepEqual(f.records, [f.parentDir]);
  assertCloses(f, [f.parentDir, 'pre_start_refusal', NO_RECOVERY]);
});

test('stop after the parent reply keeps its recorded verdict and all files (pre-mortem 4)', async () => {
  let checked = false;
  const f = fixture({ allowed: true, async beforeChildAdmission({ parentDir }) {
    const before = snapshot(parentDir);
    const result = await stop({ run: parentDir });
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /already has a verdict \(LIMIT\); no changes made/);
    assert.deepEqual(snapshot(parentDir), before);
    checked = true;
  } });
  await f.execute();
  assert.equal(checked, true);
  assert.equal(f.runs.length, 2);
  assert.equal(f.calls.filter((call) => call === 'reserve').length, 1);
});

for (const [trigger, endCause] of [
  ['deadline', 'deadline_stop'], ['stream-error', 'infrastructure_failure'],
  ['spawn-error', 'infrastructure_failure'], ['unknown', null], [null, null],
]) {
  test(`a pass with stop trigger ${trigger} closes from its first stop evidence`, async () => {
    const f = fixture({ parentTrigger: trigger, parentStatus: 'FAIL' });
    await f.execute();
    assert.equal(json(f.parentDir, 'status.json').stop.trigger, trigger ?? undefined);
    assertCloses(f, [f.parentDir, endCause, NO_RECOVERY]);
    assert.deepEqual(f.calls, ['admit:parent', 'run:parent', 'collect:parent', 'commit:parent', 'exit']);
    assert.deepEqual(f.exits, [exitCodeFor('FAIL')]);
  });
}

test('initial closed admission is silent even with a settlement marker and existing verdict', async () => {
  const f = fixture({ parentRefusal: 'closed', marked: ['parent'] });
  writeJson(f.parentDir, 'meta.json', { status: 'OK', finished_at: PARENT_FINISH });
  writeStatus(f.parentDir, { state: 'finished', status: 'OK', finished_at: PARENT_FINISH });
  const before = snapshot(f.parentDir);
  await f.execute();
  assertCloses(f);
  assert.deepEqual(f.calls, [`admit:${path.basename(f.parentDir)}`, 'exit']);
  assert.deepEqual(f.exits, [exitCodeFor('FAIL')]);
  assert.equal(fs.existsSync(path.join(f.parentDir, 'reply.txt')), false);
  assert.deepEqual(snapshot(f.parentDir), before);
});

for (const marked of [['parent', 'child'], ['parent'], ['child']]) {
  test(`settlement follows each attempt's own marker (${marked.join(' and ')} marked)`, async () => {
    const f = fixture({ allowed: true, marked, parentTrigger: 'deadline', childTrigger: 'stream-error',
      beforeChildAdmission({ parentDir, childDir }) {
        assert.equal(fs.existsSync(path.join(parentDir, SETTLEMENT_FILE)), marked.includes('parent'));
        assert.equal(fs.existsSync(path.join(childDir, SETTLEMENT_CLOSE_FILE)), false);
      } });
    await f.execute();
    assertCloses(f, [f.parentDir, 'deadline_stop', RESERVED], [f.childDir, 'infrastructure_failure', NO_RECOVERY]);
    assert.equal(json(f.parentDir, 'status.json').stop.stopped_at, '2026-10-17T00:00:30.000Z');
    assert.equal(json(f.parentDir, 'status.json').recovery.reserved_at, '2026-10-17T00:02:00.000Z');
    for (const [index, [role, dir, runId, finishedAt, endCause, recoveryDecision]] of [
      ['parent', f.parentDir, PARENT_ID, PARENT_FINISH, 'deadline_stop', RESERVED],
      ['child', f.childDir, CHILD_ID, CHILD_FINISH, 'infrastructure_failure', NO_RECOVERY],
    ].entries()) {
      if (marked.includes(role)) {
        const settlement = json(dir, SETTLEMENT_FILE);
        assert.deepEqual({ runId: settlement.runId, finishedAt: settlement.finishedAt, endCause: settlement.endCause,
          recoveryDecision: settlement.recoveryDecision }, { runId, finishedAt, endCause, recoveryDecision });
        assert.equal(f.closes[index].result.settlement, 'settled');
      } else {
        assert.equal(f.closes[index].result.marker, 'absent');
        for (const file of [SETTLEMENT_CLOSE_FILE, SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE]) {
          assert.equal(fs.existsSync(path.join(dir, file)), false);
        }
      }
    }
    assert.equal(read(f.parentDir, 'reply.txt'), `${renderReply(f.parentDir, f.cfg.agent, f.metas.get(f.parentDir))}\n`);
    assert.equal(read(f.childDir, 'reply.txt'), 'child collected reply\n');
    assert.deepEqual(f.exits, [exitCodeFor('OK')]);
  });
}

for (const file of ['reply.txt', SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE]) {
  test(`failure publishing ${file} preserves the worker verdict, reply bytes and autocommit`, async (t) => {
    const f = fixture({ marked: ['parent'], beforeClose(dir) {
      if (file === 'reply.txt') fs.writeFileSync(path.join(dir, file), 'earlier reply\n', 'utf8');
    } });
    const link = fs.linkSync;
    t.mock.method(fs, 'linkSync', (source, target) => {
      if (file !== 'reply.txt' && target === path.join(f.parentDir, file)) throw new Error('injected close failure');
      return link(source, target);
    });
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    await f.execute();
    assertCloses(f, [f.parentDir, 'completed', NO_RECOVERY]);
    assert.equal(f.closes[0].result.settlement, file === 'reply.txt' ? 'blocked' : 'failed');
    assert.equal(stderr.mock.callCount(), 1);
    assert.deepEqual(f.exits, [exitCodeFor('LIMIT')]);
    assert.equal(read(f.parentDir, 'meta.json'), f.metaBytes.get(f.parentDir));
    assert.equal(read(f.parentDir, 'reply.txt'), file === 'reply.txt' ? 'earlier reply\n' : 'parent collected reply\n');
  });
}
