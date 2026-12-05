import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { advisorTaskDecision, advisorTaskOrRefuse } from '../../src/home/lib/runner/advise-carry.mjs';
import { arbiterInputDecision, arbiterInputOrRefuse } from '../../src/home/lib/runner/arbiter-launch.mjs';
import { RunnerUsageError, withActionRow } from '../../src/home/lib/runner/args.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { passDecision, passGate } from '../../src/home/lib/runner/pass-gate.mjs';
import { taskFingerprint } from '../../src/home/lib/write-meta.mjs';

const taskText = 'Finish the ordered work.';
const advisorTaskText = '## Options\n- one: One option\n- two: Another option\n\n## Paths\n- src/';

function fixture(t) {
  const projectRunsRoot = makeTempTree('pass-decision-');
  t.after(() => removeTempTree(projectRunsRoot));
  const repoRoot = path.join(projectRunsRoot, 'repo');
  const opts = { slug: 'review', orderId: 'old', agent: 'codex-scout', phase: 'default', continue: false };

  function run(verdict) {
    const dir = path.join(projectRunsRoot, 'A');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
      repo: repoRoot, slug: opts.slug, order_id: opts.orderId, task_hash: taskFingerprint(taskText),
      state: 'finished', agent: opts.agent, phase: opts.phase,
    }), 'utf8');
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      status: verdict, agent: opts.agent, phase: opts.phase, reason: 'Recorded outcome',
    }), 'utf8');
  }

  return { input: { opts, taskText, header: {}, projectRunsRoot, repoRoot }, run };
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
