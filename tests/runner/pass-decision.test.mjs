import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { advisorTaskDecision, advisorTaskOrRefuse } from '../../src/home/lib/runner/advise-carry.mjs';
import { arbiterInputDecision, arbiterInputOrRefuse } from '../../src/home/lib/runner/arbiter-launch.mjs';
import { RunnerUsageError, withActionRow } from '../../src/home/lib/runner/args.mjs';
import { attach } from '../../src/home/lib/runner/attach.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { inspectAttachTarget } from '../../src/home/lib/runner/attach-target.mjs';
import { passDecision, passGate } from '../../src/home/lib/runner/pass-gate.mjs';
import { TASK_HASH_SCHEME } from '../../src/home/lib/meta/chain.mjs';
import { taskFingerprint } from '../../src/home/lib/write-meta.mjs';

const taskText = 'Finish the ordered work.';
const advisorTaskText = '## Options\n- one: One option\n- two: Another option\n\n## Paths\n- src/';
const arbiterBrief = `## Question
Should the migration preserve the legacy records?

## Options
- keep: Preserve the legacy records.
- purge: Permanently remove the legacy records.

## Trigger
irreversible

## Position
keep: Preserve the records for rollback.

## Paths
- src/home/lib/runner/pass-gate.mjs`;
const resumeNote = 'Resume the stopped arbitration using its frozen brief.';

function fixture(t, agent = 'codex-scout') {
  const projectRunsRoot = makeTempTree('pass-decision-');
  t.after(() => removeTempTree(projectRunsRoot));
  const repoRoot = path.join(projectRunsRoot, 'repo');
  const opts = { slug: 'review', orderId: 'old', agent, phase: 'default', continue: false };
  const body = agent === 'codex-arbiter' ? arbiterBrief : taskText;

  function run(verdict, { name = 'A', status, meta } = {}) {
    const dir = path.join(projectRunsRoot, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
      repo: repoRoot, slug: opts.slug, order_id: opts.orderId, task_hash: taskFingerprint(body),
      state: 'finished', agent: opts.agent, phase: opts.phase, task_hash_scheme: TASK_HASH_SCHEME, ...status,
    }), 'utf8');
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      status: verdict, agent: opts.agent, phase: opts.phase, reason: 'Recorded outcome', ...meta,
    }), 'utf8');
    return dir;
  }

  return { input: { opts, taskText: body, header: {}, projectRunsRoot, repoRoot, runEnv: { models: {} } }, run };
}

function refusalError(decision, action, exitCode) {
  assert.deepEqual(decision, { refusal: { text: decision.refusal?.text, action, exit: exitCode } });
  assert.doesNotMatch(decision.refusal.text, /^Action: /m);
  return { constructor: RunnerUsageError, message: withActionRow(decision.refusal.text, action), exitCode };
}

test('a same-order repeat without a grant has refusal value and launcher parity', async (t) => {
  const { input, run } = fixture(t);
  run('FAIL');
  const attachAt = t.mock.fn(() => null);
  const stderr = t.mock.method(console, 'error', () => {});

  const decision = await passDecision({ ...input, attachAt });
  const expected = refusalError(decision, 'grant-decision', EXIT.USAGE);
  assert.equal(attachAt.mock.callCount(), 1);
  assert.equal(stderr.mock.callCount(), 0);
  await assert.rejects(passGate(input), expected);
  assert.deepEqual(stderr.mock.calls.map(({ arguments: args }) => args), [[`run-codex: ${expected.message}`]]);
});

test('OW-114: arbitration replay preserves the saved FAIL and only appends an accepted grant', async (t) => {
  const { input, run } = fixture(t, 'codex-arbiter');
  const replyPath = path.join(run('FAIL'), 'reply.txt');
  const legacy = 'FAIL — Recorded outcome\nReady grant line: continue: A — Recorded outcome.';
  fs.writeFileSync(replyPath, `${legacy}\n`, 'utf8');
  const stdout = t.mock.method(console, 'log', () => {});

  assert.deepEqual(await passDecision({ ...input, attachAt: attach }), { exitCode: EXIT.FAIL });
  assert.deepEqual(stdout.mock.calls.map(({ arguments: args }) => args.join(' ')).slice(-2), [
    legacy,
    'Ready retry line: retry: A — Recorded outcome (repeats that pass under order old).',
  ]);
  assert.equal(fs.readFileSync(replyPath, 'utf8'), `${legacy}\n`);
});

for (const [verdict, repair] of [
  ['FAIL', ' To repeat the failed pass of this arbitration, use `retry:` naming A.'],
  ['OK', ''],
  ['LIMIT', ''],
]) {
  test(`an unattached arbitration with verdict ${verdict} offers only admissible repairs`, async (t) => {
    const { input, run } = fixture(t, 'codex-arbiter');
    const dir = run(verdict);
    const attachAt = t.mock.fn(() => null);
    const decision = await passDecision({ ...input, attachAt });
    refusalError(decision, 'grant-decision', EXIT.USAGE);
    assert.equal(attachAt.mock.callCount(), 1);
    assert.equal(decision.refusal.text,
      `Order id "old" already has a started arbitration. Latest started pass: ${dir}. ` +
      `A new arbitration needs a new order id.${repair} The run folder was not created; quota was not spent.`);
    assert.doesNotMatch(decision.refusal.text, /continue:/);
  });
}

test('OW-074 D3: arbitration offers retry repair only when its profile proves a model change', async (t) => {
  const { input, run } = fixture(t, 'codex-arbiter');
  run('FAIL', { meta: { profile: { model: 'recorded-model' }, stop_fact: { kind: 'capacity-then-silence', version: 1 } } });
  for (const model of ['recorded-model', 'different-model']) {
    let reads = 0;
    const decision = await passDecision({
      ...input, attachAt: () => null,
      runEnv: { get models() { reads++; return { arbiter: { model } }; } },
    });
    refusalError(decision, 'grant-decision', EXIT.USAGE);
    assert.equal(decision.refusal.text.includes('use `retry:` naming A'), model === 'different-model');
    assert.equal(reads, 1);
  }
});

test('a stopped arbitration with frozen inputs offers resume and accepts a plain note', async (t) => {
  const { input, run } = fixture(t, 'codex-arbiter');
  const startedAt = '2026-10-03T18:00:00.000Z';
  const stoppedAt = '2026-10-03T18:01:00.000Z';
  const thread = 'arbiter-repeat-thread';
  const codexHome = path.join(input.repoRoot, 'codex-home');
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  });
  const day = new Date(startedAt);
  const sessions = path.join(codexHome, 'sessions', String(day.getFullYear()),
    String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `rollout-2026-10-03T18-00-00-${thread}.jsonl`),
    JSON.stringify({ timestamp: stoppedAt, ordinal: 1, type: 'session_meta', payload: { id: thread } }) + '\n', 'utf8');
  const dir = run('FAIL', {
    status: { started_at: startedAt, source_revision: null },
    meta: {
      session_id: thread, stop: { trigger: 'deadline', tree_stop: { state: 'stopped' },
        session: { state: 'observed', last_record_at: stoppedAt } },
    },
  });
  const repeat = { ...input, attachAt: () => null };
  assert.doesNotMatch((await passDecision(repeat)).refusal.text, /resume:/);
  for (const [name, raw] of Object.entries({
    'worker.json': '{"profile":{}}',
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: thread }) + '\n',
    'task-original.md': arbiterBrief,
    'schema.json': '{"type":"object"}',
    'arbiter-input.json': '{}',
  })) fs.writeFileSync(path.join(dir, name), raw, 'utf8');
  const offered = await passDecision(repeat);
  refusalError(offered, 'grant-decision', EXIT.USAGE);
  assert.match(offered.refusal.text, /use `retry:` or `resume:` naming A/);

  assert.notEqual(taskFingerprint(resumeNote), taskFingerprint(arbiterBrief));
  const resumed = await passDecision({
    ...repeat, taskText: resumeNote, opts: { ...input.opts, continue: true },
    header: { grant: { kind: 'resume', run: 'A', reason: resumeNote } },
    runEnv: { get models() { assert.fail('a resume uses the frozen profile'); } },
  });
  assert.equal(resumed.resumedFrom, 'A', resumed.refusal?.text);
  assert.equal(Object.hasOwn(resumed, 'profile'), false);
  assert.equal(resumed.resumeInputs.files['task-original.md'], arbiterBrief);
});

for (const kind of [null, 'retry', 'resume']) {
  const title = kind === 'resume'
    ? 'a plain note attaches to an existing arbitration resume'
    : `a changed arbitration brief refuses before ${kind ?? 'ordinary'} attach and the same brief attaches`;
  test(title, async (t) => {
    const { input, run } = fixture(t, 'codex-arbiter');
    run('FAIL');
    const dir = run('OK', {
      name: 'B', status: kind ? { [kind === 'retry' ? 'retry_of' : 'resumed_from']: 'A' } : {},
    });
    fs.writeFileSync(path.join(dir, 'reply.txt'), 'OK — arbitration completed\n', 'utf8');
    const attachAt = t.mock.fn((target) => {
      const observed = inspectAttachTarget(target);
      assert.equal(observed.kind, 'target');
      assert.equal(observed.entry.run, 'B');
      return EXIT.OK;
    });
    const repeat = {
      ...input, taskText: kind === 'resume' ? resumeNote : input.taskText,
      attachAt, opts: { ...input.opts, continue: kind !== null },
      header: kind ? { grant: { kind, run: 'A', reason: taskText } } : {},
    };
    if (kind !== 'resume') {
      const changedBrief = arbiterBrief.replace('for rollback', 'for auditing');
      const changed = await passDecision({ ...repeat, taskText: changedBrief });
      refusalError(changed, 'usage', EXIT.USAGE);
      assert.match(changed.refusal.text, /A changed brief needs a new order id/);
      assert.ok(changed.refusal.text.includes(dir));
      assert.equal(attachAt.mock.callCount(), 0);
    }

    assert.deepEqual(await passDecision(repeat), { exitCode: EXIT.OK });
    assert.equal(attachAt.mock.callCount(), 1);
  });
}

test('an arbitration record without a task hash keeps its unknown-owner attach behavior', async (t) => {
  const { input, run } = fixture(t, 'codex-arbiter');
  const dir = run('OK', { status: { task_hash: undefined } });
  fs.writeFileSync(path.join(dir, 'reply.txt'), 'OK — legacy arbitration\n', 'utf8');
  const attachAt = t.mock.fn((target) => {
    assert.equal(inspectAttachTarget(target).kind, 'target');
    return EXIT.OK;
  });
  assert.deepEqual(await passDecision({ ...input, attachAt }), { exitCode: EXIT.OK });
  assert.equal(attachAt.mock.callCount(), 1);
});

test('an arbitration hash from an older scheme keeps the comparison diagnostic', async (t) => {
  const { input, run } = fixture(t, 'codex-arbiter');
  run('OK', { status: { task_hash: 'old-hash', task_hash_scheme: 1 } });
  const attachAt = t.mock.fn(() => EXIT.OK);
  const decision = await passDecision({ ...input, attachAt });
  refusalError(decision, 'usage', EXIT.USAGE);
  assert.match(decision.refusal.text, /recorded before the task header \(hash scheme 2\), so its task cannot be compared/);
  assert.doesNotMatch(decision.refusal.text, /continue:/);
  assert.equal(attachAt.mock.callCount(), 0);
});

test('a build repeat preserves the existing refusal text byte for byte', async (t) => {
  const { input, run } = fixture(t, 'codex-build');
  const dir = run('FAIL');
  const decision = await passDecision({ ...input, attachAt: () => null });
  refusalError(decision, 'grant-decision', EXIT.USAGE);
  assert.equal(decision.refusal.text,
    '`continue:` is required: runs for task “review” already exist in this repository (1), ' +
    `latest: ${dir}. A repeat run is allowed, but the orchestrator decides, not the runner: it read the ` +
    'previous response and knows whether work remains. Add `continue:` if you are finishing the same task; ' +
    'changing `slug:` with the same task text does not stop it being a repeat. ' +
    'Ready grant line: continue: A — Recorded outcome. ' +
    'Ready retry line: retry: A — Recorded outcome (repeats that pass under order old). ' +
    'The run folder was not created; quota was not spent.');
});

test('a grant-less advise call can refuse before the ordinary attach checkpoint', async (t) => {
  const { input } = fixture(t);
  const attachAt = t.mock.fn(() => assert.fail('refusals before ordinary attach must not call attachAt'));
  const decision = await passDecision({
    ...input, attachAt, taskText: advisorTaskText, opts: { ...input.opts, agent: 'codex-advisor', phase: 'advise' },
  });
  refusalError(decision, 'advisor-scope-result', EXIT.FAIL);
  assert.equal(attachAt.mock.callCount(), 0);
});

test('the ordinary attach checkpoint uses the target without beforeWait and returns its exit code', async (t) => {
  const { input } = fixture(t);
  const attachAt = t.mock.fn(async () => EXIT.OK);
  const decision = await passDecision({ ...input, attachAt });
  assert.deepEqual(decision, { exitCode: EXIT.OK });
  assert.deepEqual(attachAt.mock.calls.map(({ arguments: args }) => args), [[{
    runsRoot: input.projectRunsRoot, repo: input.repoRoot, agent: input.opts.agent, slug: input.opts.slug,
    taskHash: taskFingerprint(taskText), orderId: input.opts.orderId, chain: [], decisions: null,
    grantRun: undefined, isContinue: false, noWait: undefined, retryRun: undefined, resumeRun: undefined,
  }]]);
});

test('the granted attach checkpoint precedes the handoff refusal', async (t) => {
  const { input, run } = fixture(t);
  run('LIMIT');
  const granted = {
    ...input, opts: { ...input.opts, continue: true },
    header: { grant: { kind: 'retry', run: 'A', reason: taskText } },
  };
  const hit = t.mock.fn(() => EXIT.LIMIT);
  assert.deepEqual(await passDecision({ ...granted, attachAt: hit }), { exitCode: EXIT.LIMIT });
  assert.deepEqual(hit.mock.calls.map(({ arguments: args }) => args), [[{
    runsRoot: input.projectRunsRoot, repo: input.repoRoot, agent: input.opts.agent, slug: input.opts.slug,
    taskHash: taskFingerprint(taskText), orderId: input.opts.orderId, chain: ['A'], decisions: null,
    grantRun: undefined, isContinue: true, noWait: undefined, retryRun: 'A', resumeRun: undefined,
  }]]);

  const miss = t.mock.fn(() => null);
  const decision = await passDecision({ ...granted, attachAt: miss });
  refusalError(decision, 'limit', EXIT.USAGE);
  assert.match(decision.refusal.text, /was handed off to the next executor/);
  assert.equal(miss.mock.callCount(), 1);
});

for (const [name, decide, wrap, input, action] of [
  ['advisorTaskDecision', advisorTaskDecision, advisorTaskOrRefuse,
    { taskText: advisorTaskText, phase: 'advise' }, 'advisor-scope-result'],
  ['arbiterInputDecision', arbiterInputDecision, arbiterInputOrRefuse, { taskText: '' }, 'usage'],
]) {
  test(`${name} returns a refusal for broken input with wrapper parity`, (t) => {
    const stderr = t.mock.method(console, 'error', () => {});
    const expected = refusalError(decide(input), action, EXIT.FAIL);
    assert.equal(stderr.mock.callCount(), 0);
    assert.throws(() => wrap(input), expected);
    assert.deepEqual(stderr.mock.calls.map(({ arguments: args }) => args), [[`run-codex: ${expected.message}`]]);
  });
}
