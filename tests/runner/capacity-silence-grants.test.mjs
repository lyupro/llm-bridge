/** OW-074 D3 rechecks capacity-then-silence grants before starting a pass. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { parseTaskHeader } from '../../src/home/lib/task-header.mjs';
import { retryRefusal, resumeRefusal } from '../../src/home/lib/runner/continuation.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { passGate } from '../../src/home/lib/runner/pass-gate.mjs';
import { RECORDED_STATUS } from '../../src/home/lib/runner/recorded-statuses.mjs';
import { fixture, run, running } from './attach-fixtures.mjs';

const fixtures = new URL('../meta/fixtures/capacity-silence/', import.meta.url);
const events = fs.readFileSync(new URL('incident.events.jsonl', fixtures), 'utf8');
const frozen = readJsonFileSync(new URL('incident.status.json', fixtures));
const runName = '2026-12-02_161857_capacity-silence';
const agent = 'codex-scout';
const phase = 'default';
const orderId = 'order-1';
const lastRecordAt = '2026-12-02T15:30:24.156Z';
const deadlineReason = 'run stopped on its deadline after 900018 ms';
const stopFact = { kind: 'capacity-then-silence', version: 1 };
const recordedMeta = {
  stop_fact: stopFact,
  reason: `${deadlineReason}. Last transport report: model at capacity, then silence.`,
};
const resumeNextStep = 'Choose another model for this role (/llm-bridge:model) and grant retry on a fresh thread, ' +
  'or wait and submit a new order later.';
const suffix = ' The run folder was not created; quota was not spent.';
const action = '\nAction: nothing was started and no quota was spent; the grant does not fit the run it names: ' +
  "read that run's outcome, then call again with the grant or new order id the refusal names; " +
  'never change the task to get past it (llm-bridge guidance order-next)';

function setup(t, { meta = {}, status = {}, stream = events } = {}) {
  const projectRunsRoot = fixture(t);
  const repoRoot = path.join(projectRunsRoot, 'repo');
  const stop = {
    ...frozen.stop,
    tree_stop: { state: 'stopped' },
    session: { state: 'observed', last_record_at: lastRecordAt },
  };
  const dir = run(projectRunsRoot, runName, running(repoRoot, {
    ...frozen, agent, phase, state: 'finished', pid: null, stop, ...status,
  }), {
    'events.jsonl': stream,
    'meta.json': JSON.stringify({
      status: RECORDED_STATUS.FAIL, reason: deadlineReason, result_ok: false,
      session_id: 'incident-thread', stop, ...meta,
    }),
  });
  return { dir, projectRunsRoot, repoRoot };
}

const grantFor = (kind) => parseTaskHeader(`${kind}: ${runName} — finish the pass`).grant;

function runFiles(dir) {
  return fs.readdirSync(dir).sort().map((file) => [file, fs.readFileSync(path.join(dir, file))]);
}

for (const [label, artifacts] of [
  ['recorded stop fact', { meta: recordedMeta, stream: '' }],
  ['legacy frozen incident', {}],
]) {
  for (const [kind, expected] of [
    ['retry', `Retry is refused: run ${runName} ended with capacity-then-silence (failed model: unknown, next model: unknown). ` +
      'Model-change proof is impossible. Wait and submit a new order later.'],
    ['resume', `Resume is refused: run ${runName} cannot be resumed: capacity-then-silence. ${resumeNextStep}`],
  ]) {
    test(`${kind} rechecks the ${label} without changing any run files`, async (t) => {
      const { dir, projectRunsRoot, repoRoot } = setup(t, artifacts);
      const before = runFiles(dir);
      await assert.rejects(passGate({
        opts: { agent, phase, slug: 'async-start', orderId, continue: true },
        header: { grant: grantFor(kind) }, taskText: 'Finish the previous pass.',
        projectRunsRoot, repoRoot, runEnv: { models: {} }, beforeWait: () => assert.fail('must refuse before waiting'),
      }), (error) => {
        assert.equal(error.exitCode, EXIT.USAGE);
        assert.equal(error.message, expected + suffix + action);
        return true;
      });
      assert.deepEqual(fs.readdirSync(projectRunsRoot), [runName]);
      assert.deepEqual(runFiles(dir), before);
    });
  }
}

const assertNotRead = () => assert.fail('must refuse before reading the thread');
const freshThread = () => ({ state: 'observed', last_record_at: lastRecordAt });
const stopped = () => false;

for (const kind of ['retry', 'resume']) {
  function decide(root, { chain = [runName], order = orderId, liveness = stopped, readSession = assertNotRead } = {}) {
    const grant = grantFor(kind);
    return kind === 'retry'
      ? retryRefusal(root, chain, true, order, grant, liveness)
      : resumeRefusal(root, chain, order, grant, { agent, phase, liveness, readSession });
  }

  test(`${kind} keeps earlier grant refusals ahead of the stop fact`, (t) => {
    const { projectRunsRoot: root } = setup(t, { meta: recordedMeta });
    const mustNotCheckLiveness = () => assert.fail('must refuse before checking liveness');
    assert.match(decide(root, { chain: [runName, 'later'], order: 'other', liveness: mustNotCheckLiveness }),
      /not the LAST run/u);
    assert.match(decide(root, { order: 'other', liveness: mustNotCheckLiveness }), /order_id order-1 differs from order other/u);
    assert.match(decide(root, { liveness: () => true }), /worker may still be alive and writing/u);
  });

  test(`${kind} still admits an ordinary deadline and an unrelated legacy failure`, (t) => {
    const ordinary = setup(t, { stream: events.replace(/[^\n]+\n$/u, '{"type":"error","message":"ordinary reconnect"}\n') });
    const unrelated = setup(t, { meta: { reason: 'run committed during a build' } });
    for (const { projectRunsRoot: root } of [ordinary, unrelated]) {
      assert.equal(decide(root, { readSession: freshThread }), null);
    }
  });

  test(`${kind} refuses a recovered pass as ended OK`, (t) => {
    const { projectRunsRoot: root } = setup(t, {
      meta: { status: RECORDED_STATUS.OK, reason: null, result_ok: true },
      status: { stopped_on_deadline: false }, stream: events + '{"type":"turn.completed"}\n',
    });
    const message = decide(root);
    assert.match(message, /ended OK/u);
    assert.doesNotMatch(message, /capacity-then-silence\./u);
  });
}

test('resume preserves its phase identity refusal ahead of the stop fact', (t) => {
  const { projectRunsRoot: root } = setup(t, { meta: recordedMeta });
  assert.equal(resumeRefusal(root, [runName], orderId, grantFor('resume'), {
    agent, phase: 'different', liveness: stopped, readSession: assertNotRead,
  }), `a resume continues the named run's own agent and phase: ${agent}/${phase}.` + suffix);
});
