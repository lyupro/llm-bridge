import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { prepareLauncherHandoff, refuseLauncherHandoff } from '../../src/home/lib/runner/launcher-handoff.mjs';
import { ownAttempt, releaseAttempt } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { workerOrder } from '../../src/home/lib/runner/worker-order.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const token = 'da23cedd-6587-4a43-9957-a7fe233ddb09';

function withAttempt(marker, work) {
  return withTempTree('launcher-handoff-', (root) => {
    const runDir = path.join(root, '2026-12-05_193500.rid1_fixture');
    fs.mkdirSync(runDir);
    publishRunId(runDir, runId);
    const status = marker === 'absent' ? { state: 'running' } : { state: 'running', settlement_generation: 1 };
    fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify(status), 'utf8');
    if (marker === 'marked') {
      fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes({
        version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g4b',
        agent: 'codex-scout', registeredAt: '2026-12-05T19:35:00.000Z',
        requestedModel: 'test-model', requestedModelSource: 'family',
        repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
      }));
    }
    return work(runDir);
  });
}

test('an absent marker leaves the attempt unmarked without issuing a handoff', (t) =>
  withAttempt('absent', async (runDir) => {
    const issue = t.mock.fn();
    const files = fs.readdirSync(runDir);
    assert.deepEqual(await prepareLauncherHandoff(runDir, { issue }), { marked: false });
    assert.equal(issue.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(runDir), files);
  }));

test('a marked attempt issues with the recorded run ID and returns the token and credential', (t) =>
  withAttempt('marked', async (runDir) => {
    const credential = Object.freeze({
      runId, generation: 1, role: 'launcher', pid: process.pid,
      processStartedAt: performance.timeOrigin, handoffToken: token,
    });
    const issue = t.mock.fn(async () => ({ issued: true, token, generation: 1, credential }));
    const prepared = await prepareLauncherHandoff(runDir, { issue });
    assert.deepEqual(prepared, { marked: true, token, credential });
    assert.equal(prepared.credential, credential);
    assert.deepEqual(issue.mock.calls.map((call) => call.arguments), [[{ runDir, runId }]]);
  }));

for (const reason of ['gate-timeout', 'gate-unsupported', 'fenced']) {
  test(`a marked attempt refuses when issuance reports ${reason}`, () =>
    withAttempt('marked', async (runDir) => {
      const issue = async () => ({ issued: false, reason });
      assert.deepEqual(await prepareLauncherHandoff(runDir, { issue }), { refused: true, reason });
    }));
}

test('an issuance error becomes a refusal with its message', () =>
  withAttempt('marked', async (runDir) => {
    const reason = 'owner record is invalid';
    const issue = async () => { throw new Error(reason); };
    assert.deepEqual(await prepareLauncherHandoff(runDir, { issue }), { refused: true, reason });
  }));

test('conflicting marker evidence refuses without issuing a handoff', (t) =>
  withAttempt('integrity', async (runDir) => {
    const issue = t.mock.fn();
    assert.deepEqual(await prepareLauncherHandoff(runDir, { issue }), {
      refused: true, reason: 'marker: conflict',
    });
    assert.equal(issue.mock.callCount(), 0);
  }));

test('an unmarked handoff refusal records a pre-start failure and replies via the console', (t) =>
  withAttempt('absent', async (runDir) => {
    const output = t.mock.method(console, 'log', () => {});
    ownAttempt(runDir);
    try {
      assert.deepEqual(await refuseLauncherHandoff(runDir, 'codex-scout', 'gate-timeout'), { written: true });
    } finally {
      releaseAttempt(runDir);
    }

    const status = JSON.parse(fs.readFileSync(path.join(runDir, 'status.json'), 'utf8'));
    assert.equal(status.state, 'aborted_pre_start');
    assert.equal(fs.existsSync(path.join(runDir, SETTLEMENT_CLOSE_FILE)), false);
    assert.equal(output.mock.callCount(), 1);
    assert.deepEqual(output.mock.calls[0].arguments[0].split('\n').slice(0, 3), [
      'FAIL — attempt handoff refused: gate-timeout',
      orderDiagnosticMessage('next-action', { variant: 'runner-fault' }),
      orderDiagnosticMessage('codex-not-started'),
    ]);
    assert.equal(fs.existsSync(path.join(runDir, 'worker.json')), false);
  }));

test('a marked handoff refusal grants no terminal authority', (t) =>
  withAttempt('marked', async (runDir) => {
    const files = fs.readdirSync(runDir);
    const output = t.mock.method(console, 'log', () => {});
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    ownAttempt(runDir);
    try {
      assert.deepEqual(await refuseLauncherHandoff(runDir, 'codex-scout', 'gate-timeout'),
        { written: false, reason: 'missing-credential' });
    } finally {
      releaseAttempt(runDir);
    }
    assert.deepEqual(fs.readdirSync(runDir), files);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runDir, 'status.json'), 'utf8')),
      { state: 'running', settlement_generation: 1 });
    assert.equal(output.mock.callCount(), 0);
    assert.equal(stderr.mock.callCount(), 1);
    assert.match(stderr.mock.calls[0].arguments[0], /attempt handoff refused: gate-timeout.*left to its closer/);
  }));

test('worker orders omit an undefined token and put a supplied token between resume and args', () => {
  const fields = { args: ['exec'] };
  const legacy = workerOrder(fields);
  assert.equal(Object.hasOwn(legacy, 'handoff_token'), false);

  const marked = workerOrder({ ...fields, handoffToken: token });
  assert.equal(marked.handoff_token, token);
  assert.deepEqual(Object.keys(marked).slice(-3), ['resume', 'handoff_token', 'args']);
});
