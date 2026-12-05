/** OW-098 D22: only the worker that accepts a marked attempt's handoff can start paid work. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { readAttemptOwner } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { getRun, setRun, setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { admitWorker } from '../../src/home/lib/runner/worker-admission.mjs';
import { worker } from '../../src/home/lib/runner/worker.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const token = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const orderId = 'OW-098';
const decide = (marker) => () => ({ marker });
const callArgs = (mock) => mock.mock.calls.map((call) => call.arguments);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value)}\n`, 'utf8');

function withAdmissionFixture(work, { marked = false, recorded = true } = {}) {
  return withTempTree('worker-admission-handoff-', (root) => {
    const runDir = path.join(root, '2026-12-05_193500.rid1_fixture');
    const statusPath = path.join(runDir, 'status.json');
    fs.mkdirSync(runDir);
    if (recorded) publishRunId(runDir, runId);
    writeJson(statusPath, { state: 'running', pid: 123, ...(marked ? { settlement_generation: 1 } : {}) });
    if (marked) {
      fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes({
        version: 1, runId, settlementGeneration: 1, orderId, phase: '7.4g4c',
        agent: 'codex-scout', registeredAt: '2026-12-05T19:35:00.000Z',
        requestedModel: 'test-model', requestedModelSource: 'family',
        repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
      }));
    }
    return work({ input: { runDir, orderId }, statusPath, before: fs.readFileSync(statusPath) });
  });
}

function assertIdentity(statusPath) {
  const { state, pid, runner_pid, process_started_at } = readJson(statusPath);
  assert.deepEqual({ state, pid, runner_pid, process_started_at }, {
    state: 'running', pid: process.pid, runner_pid: process.pid, process_started_at: performance.timeOrigin,
  });
}

test('absent marker admits without consulting the handoff', (t) =>
  withAdmissionFixture(async ({ input, statusPath }) => {
    const accept = t.mock.fn();
    assert.deepEqual(await admitWorker({ ...input, decideMarker: decide('absent'), accept }), { admitted: true });
    assert.deepEqual(callArgs(accept), []);
    assertIdentity(statusPath);
  }, { recorded: false }));

test('marker integrity refusal preserves status and skips the handoff', (t) =>
  withAdmissionFixture(async ({ input, statusPath, before }) => {
    const accept = t.mock.fn();
    assert.deepEqual(await admitWorker({ ...input, decideMarker: decide('integrity'), accept }), {
      admitted: false, reason: 'marker-integrity',
    });
    assert.deepEqual(callArgs(accept), []);
    assert.deepEqual(fs.readFileSync(statusPath), before);
  }));

test('a marked worker accepts under the order claim before writing its identity', (t) =>
  withAdmissionFixture(async ({ input, statusPath, before }) => {
    const servers = [];
    const createServer = (listener) => {
      const server = net.createServer(listener);
      servers.push(server);
      return server;
    };
    let listeningDuringAccept;
    let statusDuringAccept;
    const credential = Object.freeze({
      runId, generation: 2, role: 'worker', pid: process.pid,
      processStartedAt: performance.timeOrigin, handoffToken: null,
    });
    const accept = t.mock.fn(async () => {
      listeningDuringAccept = servers[0]?.listening;
      statusDuringAccept = fs.readFileSync(statusPath);
      return { accepted: true, credential };
    });
    const admission = await admitWorker({
      ...input, handoffToken: token, decideMarker: decide('marked'), accept, createServer,
    });
    assert.deepEqual(admission, { admitted: true, credential });
    assert.equal(admission.credential, credential);
    assert.deepEqual(callArgs(accept), [[{ runDir: input.runDir, runId, token }]]);
    if (kernelLockStrategy() !== null) assert.equal(listeningDuringAccept, true);
    assert.deepEqual(statusDuringAccept, before);
    assertIdentity(statusPath);
  }));

for (const refusal of [{ reason: 'fenced', state: 'closer' }, { reason: 'gate-timeout' }, { reason: 'gate-unsupported' }]) {
  test(`a marked attempt refused with ${refusal.reason} keeps its status bytes`, () =>
    withAdmissionFixture(async ({ input, statusPath, before }) => {
      const accept = async () => ({ accepted: false, ...refusal });
      assert.deepEqual(await admitWorker({ ...input, decideMarker: decide('marked'), accept }), {
        admitted: false, ...refusal,
      });
      assert.deepEqual(fs.readFileSync(statusPath), before);
    }));
}

for (const [label, overrides, fixtureOptions] of [
  ['handoff acceptance throws', { accept: async () => { throw new Error('gate error'); } }],
  ['marker decision throws', { decideMarker: () => { throw new Error('marker error'); } }],
  ['marked attempt lacks a recorded ID', {}, { recorded: false }],
]) {
  test(`${label} refuses with marker-integrity`, (t) =>
    withAdmissionFixture(async ({ input, statusPath, before }) => {
      const accept = t.mock.fn(async () => ({ accepted: true }));
      assert.deepEqual(await admitWorker({ ...input, decideMarker: decide('marked'), accept, ...overrides }), {
        admitted: false, reason: 'marker-integrity',
      });
      assert.deepEqual(callArgs(accept), []);
      assert.deepEqual(fs.readFileSync(statusPath), before);
    }, fixtureOptions));
}

test('a registered marked attempt transfers ownership through the real attempt gate', {
  skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false,
}, () => withAdmissionFixture(async ({ input, statusPath }) => {
  const { issued, token, generation } = await issueAttemptHandoff({ runDir: input.runDir, runId });
  assert.equal(issued, true);
  const admission = await admitWorker({ ...input, handoffToken: token });
  assertIdentity(statusPath);
  const ownerFact = readAttemptOwner(input.runDir);
  assert.equal(ownerFact.kind, 'present');
  assert.equal(ownerFact.value.generation, generation + 1);
  assert.deepEqual(ownerFact.value.owner, { role: 'worker', pid: process.pid, processStartedAt: performance.timeOrigin });
  assert.equal(ownerFact.value.handoff, null);
  assert.deepEqual(admission, {
    admitted: true,
    credential: { runId, generation: generation + 1, ...ownerFact.value.owner, handoffToken: null },
  });
  assert.ok(Object.isFrozen(admission.credential));
}, { marked: true }));

function withWorkerFixture(t, work, { orderFields = {}, parentRefusal, childRefusal, childHandoff, markedChild } = {}) {
  return withTempTree('worker-handoff-', async (root) => {
    const parentDir = path.join(root, 'parent');
    const childDir = path.join(root, 'child');
    const config = { agent: 'codex-scout', args: ['exec'], repo: root, order_id: orderId, budget_minutes: 1 };
    const order = { ...config, order_id: 'recovery-order' };
    function prepare(dir, cfg) {
      fs.mkdirSync(dir);
      writeJson(path.join(dir, 'worker.json'), cfg);
      writeJson(path.join(dir, 'status.json'), { state: 'running' });
      fs.writeFileSync(path.join(dir, 'task.md'), 'fixture task\n', 'utf8');
    }
    prepare(parentDir, { ...config, ...orderFields });
    const deps = {
      admitWorker: t.mock.fn(async ({ runDir }) => {
        const reason = runDir === parentDir ? parentRefusal : childRefusal;
        return reason ? { admitted: false, reason } : { admitted: true };
      }),
      runCodex: t.mock.fn(async () => ({ exit: 0, elapsedMs: 1, stdioDrained: true, stop: { trigger: 'exit' } })),
      collect: t.mock.fn((dir) => {
        const allowed = dir === parentDir;
        return { meta: {
          status: allowed ? 'LIMIT' : 'OK', reason: 'fixture verdict', finished_at: '2026-12-05T20:05:00.000Z',
          continuation_eligibility: { automatic: { allowed } },
        }, reply: 'fixture reply' };
      }),
      reserveRecoveryChild: t.mock.fn(() => {
        prepare(childDir, order);
        if (markedChild) {
          publishRunId(childDir, runId);
          writeJson(path.join(childDir, 'status.json'), { state: 'running', settlement_generation: 1 });
          fs.writeFileSync(path.join(childDir, RUN_REGISTRATION_FILE), runRegistrationBytes({
            version: 1, runId, settlementGeneration: 1, orderId: order.order_id, phase: '7.4g5d',
            agent: config.agent, registeredAt: '2026-12-05T19:35:00.000Z',
            requestedModel: 'test-model', requestedModelSource: 'family',
            repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
          }));
        }
        return { reserved: true, childDir, childRunId: runId, order };
      }),
      prepareChildHandoff: t.mock.fn(async (dir) => {
        assert.equal(dir, childDir);
        assert.deepEqual(getRun(), { dir: childDir, agent: config.agent });
        assert.deepEqual(callArgs(deps.closeWorkerAttempt).map(([dir]) => dir), [parentDir]);
        return childHandoff;
      }),
      closeWorkerAttempt: t.mock.fn(),
      commitRunRecord: t.mock.fn(),
      exit: t.mock.fn(),
    };
    setWorkerDir(parentDir);
    try {
      await worker(parentDir, deps);
      await work({ parentDir, childDir, deps });
    } finally {
      setWorkerDir(null);
      setRun(null, null);
    }
  });
}

for (const [label, orderFields, admissionFields] of [
  ['with the token', { handoff_token: token }, { handoffToken: token }],
  ['without a token key', {}, {}],
]) {
  test(`a fenced primary admission ${label} exits FAIL without publishing`, (t) =>
    withWorkerFixture(t, ({ parentDir, deps }) => {
      assert.deepEqual(callArgs(deps.admitWorker), [[{ runDir: parentDir, orderId, ...admissionFields }]]);
      assert.deepEqual(callArgs(deps.exit), [[EXIT.FAIL]]);
      for (const mock of [deps.runCodex, deps.closeWorkerAttempt, deps.commitRunRecord]) {
        assert.deepEqual(callArgs(mock), []);
      }
      assert.deepEqual(fs.readdirSync(parentDir).sort(), ['status.json', 'task.md', 'worker.json']);
    }, { orderFields, parentRefusal: 'fenced' }));
}

test('a recovery child receives the handoff prepared by its registrar', (t) =>
  withWorkerFixture(t, ({ parentDir, childDir, deps }) => {
    assert.deepEqual(callArgs(deps.prepareChildHandoff), [[childDir]]);
    assert.deepEqual(callArgs(deps.admitWorker), [
      [{ runDir: parentDir, orderId }],
      [{ runDir: childDir, orderId: 'recovery-order', handoffToken: token }],
    ]);
    assert.equal(deps.runCodex.mock.callCount(), 2);
    assert.deepEqual(callArgs(deps.exit), [[EXIT.OK]]);
  }, { childHandoff: { marked: true, token } }));

test('a refused child handoff preparation takes the existing child refusal route', (t) =>
  withWorkerFixture(t, ({ parentDir, childDir, deps }) => {
    assert.deepEqual(callArgs(deps.prepareChildHandoff), [[childDir]]);
    assert.deepEqual(callArgs(deps.admitWorker), [[{ runDir: parentDir, orderId }]]);
    assert.equal(deps.runCodex.mock.callCount(), 1);
    const meta = readJson(path.join(childDir, 'meta.json'));
    assert.equal(meta.status, 'FAIL');
    assert.equal(meta.reason, 'automatic continuation was not admitted: gate-timeout');
    const closes = callArgs(deps.closeWorkerAttempt);
    assert.equal(closes[1][0], childDir);
    assert.equal(closes[1][1].observations.endCause, 'pre_start_refusal');
    assert.deepEqual(callArgs(deps.commitRunRecord), [[{ runDir: parentDir }], [{ runDir: childDir }]]);
    assert.deepEqual(callArgs(deps.exit), [[EXIT.FAIL]]);
  }, { childHandoff: { refused: true, reason: 'gate-timeout' } }));

test('a recovery child fenced during admission exits without publishing for the child', (t) =>
  withWorkerFixture(t, ({ parentDir, childDir, deps }) => {
    assert.equal(deps.runCodex.mock.callCount(), 1);
    assert.deepEqual(callArgs(deps.closeWorkerAttempt).map(([dir]) => dir), [parentDir]);
    assert.deepEqual(callArgs(deps.commitRunRecord), [[{ runDir: parentDir }]]);
    assert.deepEqual(callArgs(deps.exit), [[EXIT.FAIL]]);
    assert.deepEqual(fs.readdirSync(childDir).sort(), ['status.json', 'task.md', 'worker.json']);
  }, { childHandoff: { marked: true, token }, childRefusal: 'fenced' }));

for (const [label, childHandoff, childRefusal, reason, admissionCount] of [
  ['handoff preparation', { refused: true, reason: 'gate-timeout' }, undefined, 'gate-timeout', 1],
  ['claim timeout', { marked: true, token }, 'claim-timeout', 'claim-timeout', 2],
  ['closed admission', { marked: true, token }, 'closed', 'closed', 2],
]) {
  test(`marked child ${label} refusal leaves the attempt to its closer`, (t) => {
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    return withWorkerFixture(t, ({ parentDir, childDir, deps }) => {
      assert.equal(deps.admitWorker.mock.callCount(), admissionCount);
      assert.equal(deps.runCodex.mock.callCount(), 1);
      assert.deepEqual(callArgs(deps.closeWorkerAttempt).map(([dir]) => dir), [parentDir]);
      assert.deepEqual(callArgs(deps.commitRunRecord), [[{ runDir: parentDir }]]);
      assert.deepEqual(callArgs(deps.exit), [[EXIT.FAIL]]);
      assert.deepEqual(fs.readdirSync(childDir).sort(),
        [RUN_REGISTRATION_FILE, 'run-id.json', 'status.json', 'task.md', 'worker.json'].sort());
      assert.deepEqual(readJson(path.join(childDir, 'status.json')), { state: 'running', settlement_generation: 1 });
      assert.equal(stderr.mock.callCount(), 1);
      assert.match(callArgs(stderr)[0][0], new RegExp(`automatic continuation was not admitted: ${reason}.*left to its closer`));
    }, { childHandoff, childRefusal, markedChild: true });
  });
}
