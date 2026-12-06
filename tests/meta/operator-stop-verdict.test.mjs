import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeSnapshot } from '../../src/home/lib/meta/snapshot-format.mjs';
import { assessStop } from '../../src/home/lib/meta/stop-assessment.mjs';
import { OPERATOR_STOP_REASON } from '../../src/home/lib/meta/verdict.mjs';
import { prepareVerdict } from '../../src/home/lib/write-meta.mjs';
import { buildResult, COMPLETED_COMMAND, makeRun } from './test-fixtures.mjs';

const agent = 'codex-build';
const operatorStop = { stop: { trigger: 'operator-request' } };
const workRow = { path: 'src/example.mjs', state: '1\t2' };
const changes = [{ file: workRow.path }];
const successfulRun = {
  result: buildResult(changes),
  before: encodeSnapshot([]),
  after: encodeSnapshot([workRow]),
  events: [COMPLETED_COMMAND],
};

for (const [label, fixture, exit, stopFields] of [
  ['a filled result and zero exit', {
    ...successfulRun, result: buildResult(changes, { verify_passed: null }), status: operatorStop,
  }, 0, undefined],
  ['a quota event', { log: 'ERROR: rate limit exceeded for this account\n', status: operatorStop }, 1, undefined],
  ['a transport event', {
    events: [{ type: 'error', message: JSON.stringify({
      status: 400, error: { type: 'invalid_request_error', message: 'request body is invalid' },
    }) }],
    status: operatorStop,
  }, 1, undefined],
  ['green verification and a saved deadline', {
    ...successfulRun, status: { stop: { trigger: 'deadline' }, stopped_on_deadline: true, elapsed_ms: 60012 },
  }, 0, operatorStop],
]) {
  test(`an operator stop takes precedence over ${label}`, async () => {
    const verdict = await prepareVerdict(makeRun(fixture), agent, exit, { stopFields });
    assert.equal(verdict.status, 'FAIL');
    assert.equal(verdict.reason, OPERATOR_STOP_REASON);
  });
}

for (const [label, history, reason] of [
  ['commit', { headBefore: 'abcdef1234567890\n', headAfter: 'fedcba0987654321\n' }, /^commit made despite prohibition/],
  ['branch move', { branchBefore: 'main\n', branchAfter: 'other\n' }, /^branch moved despite prohibition/],
]) {
  test(`a build ${label} takes precedence over an operator stop`, async () => {
    const runDir = makeRun({ ...successfulRun, ...history, status: operatorStop });
    const verdict = await prepareVerdict(runDir, agent, 0, {});
    assert.equal(verdict.status, 'FAIL');
    assert.match(verdict.reason, reason);
  });
}

for (const [trigger, deadlineFields, status, reason] of [
  ['deadline', { stopped_on_deadline: true, elapsed_ms: 60012 }, 'FAIL', 'run stopped on its deadline after 60012 ms'],
  ['exit', {}, 'OK', null],
]) {
  test(`the ${trigger} trigger preserves its verdict`, async () => {
    const runDir = makeRun({ ...successfulRun, status: { ...deadlineFields, stop: { trigger } } });
    const verdict = await prepareVerdict(runDir, agent, 0, {});
    assert.deepEqual({ status: verdict.status, reason: verdict.reason }, { status, reason });
  });
}

test('a prepared exit replaces an operator stop in the saved status', async () => {
  const runDir = makeRun({ ...successfulRun, status: operatorStop });
  const verdict = await prepareVerdict(runDir, agent, 0, { stopFields: { stop: { trigger: 'exit' } } });
  assert.equal(verdict.status, 'OK');
  assert.equal(verdict.reason, null);
});

function assessmentInput(trigger, resultOk) {
  return {
    status: 'FAIL', resultOk, turnFailed: false, outputLimit: false, agentWrites: false, threadId: 'thread',
    stop: {
      trigger,
      stopped_at: '2026-10-15T08:20:00.000Z',
      result_file: { state: resultOk ? 'filled' : 'missing' },
      tree_stop: { state: 'stopped' },
      session: {
        state: 'observed',
        at_reference: {
          last_record_at: '2026-10-15T08:00:00.000Z',
          commands: { state: 'none', reason: null, pending: [] },
        },
      },
    },
    silencePolicy: { threshold_ms: 1200000 },
    recoveryPolicy: { enabled: true, brake: { value: 'on' }, budget_ms: 1102000 },
  };
}

for (const resultOk of [false, true]) {
  test(`an operator stop blocks automatic recovery with the result ${resultOk ? 'present' : 'missing'}`, () => {
    const assessment = assessStop(assessmentInput('operator-request', resultOk));
    const deadline = assessStop(assessmentInput('deadline', resultOk));
    assert.equal(assessment.situation.kind, 'operator-request');
    assert.equal(assessment.treatment.action, 'retain-stop-facts');
    const { automatic, grant } = assessment.continuation_eligibility;
    assert.equal(automatic.allowed, false);
    assert.ok(automatic.blocking_reasons.includes('operator-stop-accepted'));
    if (resultOk) assert.ok(automatic.blocking_reasons.includes('result-present'));
    assert.deepEqual(grant, deadline.continuation_eligibility.grant);
  });
}

for (const [trigger, kind, action, blockingReasons] of [
  ['deadline', 'silent-stall-candidate', 'retain-stop-facts', []],
  ['exit', 'process-exit-no-result', 'inspect-exit-and-drain', ['not-silent-stall']],
]) {
  test(`the ${trigger} trigger preserves its assessment`, () => {
    const assessment = assessStop(assessmentInput(trigger, false));
    assert.deepEqual(assessment, {
      situation: {
        version: 1, kind, cause: trigger, silence_ms: 1200000, silence_reason: null, threshold_ms: 1200000,
        commands: { state: 'none', reason: null, pending_count: 0 },
        session_state: 'observed', result_file_state: 'missing',
      },
      continuation_eligibility: {
        version: 3,
        automatic: { allowed: blockingReasons.length === 0, blocking_reasons: blockingReasons },
        grant: { allowed: true, policy_version: 3, blocking_reasons: [] },
      },
      treatment: { version: 1, effect: 'diagnostic-only', action },
    });
  });
}
