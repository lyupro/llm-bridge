/** Verifies the installed home's run rows and deletion protection. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readRunAttemptId } from '../../src/home/lib/meta/run-attempt-id.mjs';
import {
  buildRunRegistrationV1, RUN_REGISTRATION_FILE, runRegistrationBytes,
} from '../../src/home/lib/meta/run-registration-record.mjs';
import {
  projectOrderRunRows, projectRunRows, RUN_ROW_KEYS, RUN_ROWS_ORDER_FILTER, RUN_ROWS_PROTOCOL,
} from '../../src/home/lib/meta/run-rows.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { closeRunSettlement } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

function fixture(t) {
  const root = makeTempTree('run-rows-');
  t.after(() => removeTempTree(root));
  return root;
}

function makeRun(projectDir, name, files = {}) {
  const dir = path.join(projectDir, name);
  fs.mkdirSync(dir);
  for (const [file, value] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), value, 'utf8');
  }
  return dir;
}

function makePublishedRun(projectDir) {
  const dir = makeRun(projectDir, '2026-12-10_214000.rid1_Published', {
    'status.json': JSON.stringify({ state: 'finished', status: 'OK', settlement_generation: 1, order_id: 'fallback' }),
    'meta.json': '{"status":"OK"}',
  });
  const runId = '12345678-9abc-4def-8abc-123456789abc';
  publishRunId(dir, runId);
  const registration = buildRunRegistrationV1({
    version: 1, runId, settlementGeneration: 1, orderId: 'published', phase: '7.7c1', agent: 'codex',
    registeredAt: '2026-12-10T21:40:00.000Z', requestedModel: 'test-model', requestedModelSource: 'family',
    repositoryIdentity: { version: 1, gitCommonDir: '/repo/.git', rootCommits: [], reason: null },
  });
  fs.writeFileSync(path.join(dir, RUN_REGISTRATION_FILE), runRegistrationBytes(registration));
  assert.equal(closeRunSettlement(dir, {
    finishedAt: '2026-12-10T21:41:00.000Z', endCause: 'completed',
    recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
  }).outcome, 'settled');
  return dir;
}

test('publishes a frozen and ordered row contract at protocol version 2', () => {
  assert.deepEqual(RUN_ROW_KEYS, [
    'run', 'path', 'agent', 'verdict', 'tokens', 'size', 'live', 'order_id', 'phase',
    'schema', 'runId', 'orderId', 'lifecycle', 'outcome', 'outcomeReason', 'endCause', 'repositoryIdentity',
  ]);
  assert.equal(Object.isFrozen(RUN_ROW_KEYS), true);
  assert.equal(RUN_ROWS_PROTOCOL, 2);
  assert.equal(RUN_ROWS_ORDER_FILTER, 1);
});

test('keeps listing counts constant as the project grows from one to five runs', (t) => {
  const storeDir = fixture(t);
  const projectDir = path.join(storeDir, 'Project');
  fs.mkdirSync(projectDir);
  const published = makePublishedRun(projectDir);
  const list = t.mock.method(fs, 'readdirSync');

  function checkProjection(project, runCount, maxProjectListings) {
    list.mock.resetCalls();
    const rows = project(projectDir);
    assert.equal(rows.length, runCount);
    assert.equal(rows.find(({ dir }) => dir === published)?.orderId, 'published');
    assert.ok(rows.every(({ runId }) => runId !== null));

    const listed = list.mock.calls.map(({ arguments: [dir] }) => dir);
    const store = listed.filter((dir) => dir === storeDir).length;
    const projectCount = listed.filter((dir) => dir === projectDir).length;
    assert.ok(store <= 1, `Expected at most one store listing, got ${store}`);
    assert.ok(projectCount >= 1 && projectCount <= maxProjectListings, `Unexpected project listing count ${projectCount}`);
    return [store, projectCount];
  }

  const projectOrder = (dir) => projectOrderRunRows(dir, 'published');
  const fullCounts = checkProjection(projectRunRows, 1, 2);
  const orderCounts = checkProjection(projectOrder, 1, 1);

  const marked = makeRun(projectDir, '2026-12-10_214100.rid1_Unpublished');
  publishRunId(marked, '23456789-abcd-4efa-9bcd-23456789abcd');
  const legacy = makeRun(projectDir, '2026-12-10_214200_Legacy');
  makeRun(projectDir, '2026-12-10_214300_Legacy');
  makeRun(projectDir, '2026-12-10_214400_Legacy');
  const legacyId = readRunAttemptId({ runDir: legacy }).runId;

  assert.deepEqual(checkProjection(projectRunRows, 5, 2), fullCounts);
  assert.deepEqual(checkProjection(projectOrder, 5, 1), orderCounts);
  assert.equal(projectRunRows(projectDir).find(({ dir }) => dir === legacy)?.runId, legacyId);
});

test('caches a project-name lookup error only for the current projection', (t) => {
  const storeDir = fixture(t);
  const projectDir = path.join(storeDir, 'Project');
  fs.mkdirSync(projectDir);
  const published = makePublishedRun(projectDir);
  const legacy = makeRun(projectDir, 'legacy', { 'status.json': '{"order_id":"fallback"}' });
  const readdirSync = fs.readdirSync;
  let canListStore = false;
  const list = t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === storeDir && !canListStore) throw new Error('Cannot list the store');
    return readdirSync(dir, ...args);
  });

  for (const project of [projectRunRows, (dir) => projectOrderRunRows(dir, 'fallback')]) {
    list.mock.resetCalls();
    assert.deepEqual(project(projectDir).map(({ dir, orderId, runId, outcomeReason }) => [dir, orderId, runId, outcomeReason]), [
      [published, 'fallback', null, 'unreadable'],
      [legacy, 'fallback', null, 'unreadable'],
    ]);
    assert.equal(list.mock.calls.filter(({ arguments: [dir] }) => dir === storeDir).length, 1);
  }

  canListStore = true;
  assert.deepEqual(projectOrderRunRows(projectDir, 'fallback').map(({ dir }) => dir), [legacy]);
  const recovered = projectRunRows(projectDir);
  assert.equal(recovered.find(({ dir }) => dir === published)?.orderId, 'published');
  assert.ok(recovered.every(({ runId }) => runId !== null));
});

test('lists direct directories in name order and keeps damaged records visible', (t) => {
  const projectDir = fixture(t);
  const damaged = makeRun(projectDir, '2026-08-05_120000_z-damaged', {
    'meta.json': '{broken',
    'status.json': '[broken',
  });
  const legacy = makeRun(projectDir, '2026-08-05_110000_a-legacy', {
    'status.json': JSON.stringify({
      agent: 'legacy-agent',
      state: 'finished',
      started_at: '2026-08-05T11:00:00Z',
      tokens: 99,
    }),
  });
  fs.mkdirSync(path.join(legacy, 'nested'));
  fs.writeFileSync(path.join(projectDir, 'plain.txt'), 'plain file', 'utf8');

  assert.deepEqual(projectRunRows(path.relative(process.cwd(), projectDir)), [
    {
      run: path.basename(legacy), dir: legacy, agent: 'legacy-agent', verdict: 'finished',
      tokens: null, timestamp: '2026-08-05T11:00:00Z', live: false,
      order_id: null, phase: null, keep: false,
      schema: 1, runId: readRunAttemptId({ runDir: legacy }).runId, orderId: null,
      lifecycle: 'terminal', outcome: null, outcomeReason: 'absent', endCause: null,
      repositoryIdentity: { version: null, gitCommonDir: null, rootCommits: null, reason: 'legacy' },
    },
    {
      run: path.basename(damaged), dir: damaged, agent: null, verdict: null,
      tokens: null, timestamp: '2026-08-05_120000', live: false,
      order_id: null, phase: null, keep: false,
      schema: 1, runId: readRunAttemptId({ runDir: damaged }).runId, orderId: null,
      lifecycle: 'indeterminate', outcome: null, outcomeReason: 'invalid', endCause: null,
      repositoryIdentity: { version: null, gitCommonDir: null, rootCommits: null, reason: 'undetermined' },
    },
  ]);
});

test('reads order and phase independently and retains meta facts', (t) => {
  const projectDir = fixture(t);
  const status = {
    state: 'finished', agent: 'status-agent', pid: Number.MAX_SAFE_INTEGER,
    order_id: ' OW-098 ', phase: ' status-phase ', finished_at: 'status-finished',
  };
  makeRun(projectDir, 'a-meta-phase', {
    'meta.json': JSON.stringify({
      agent: ' meta-agent ', status: ' PASS ', tokens: 12, finished_at: 'meta-finished',
      order_id: 'ignored', phase: ' meta-phase ',
    }),
    'status.json': JSON.stringify(status),
  });
  makeRun(projectDir, 'b-missing-phase', {
    'meta.json': JSON.stringify({ tokens: '12' }),
    'status.json': JSON.stringify(status),
  });
  makeRun(projectDir, 'c-null-phase', {
    'meta.json': JSON.stringify({ phase: null }),
    'status.json': JSON.stringify(status),
  });
  makeRun(projectDir, 'd-no-text', {
    'meta.json': JSON.stringify({ phase: '' }),
    'status.json': JSON.stringify({ ...status, order_id: 42, phase: false }),
  });

  const [meta, missing, explicitNull, noText] = projectRunRows(projectDir);

  assert.deepEqual([meta.order_id, missing.order_id, explicitNull.order_id, noText.order_id],
    ['OW-098', 'OW-098', 'OW-098', null]);
  assert.deepEqual([meta.phase, missing.phase, explicitNull.phase, noText.phase],
    ['meta-phase', 'status-phase', 'status-phase', null]);
  assert.deepEqual([meta.agent, meta.verdict, meta.tokens, meta.timestamp, meta.keep],
    ['meta-agent', 'PASS', 12, 'meta-finished', false]);
  assert.deepEqual([missing.agent, missing.verdict, missing.tokens, missing.timestamp],
    [null, null, null, 'status-finished']);
});

test('keeps the verdict unknown when meta has no status', (t) => {
  const projectDir = fixture(t);
  makeRun(projectDir, 'run', {
    'meta.json': '{}',
    'status.json': JSON.stringify({ state: 'finished' }),
  });

  const [row] = projectRunRows(projectDir);
  assert.equal(row.verdict, null);
});

test('uses live status ahead of a meta verdict and falls back to the liveness state', (t) => {
  const projectDir = fixture(t);
  const status = { state: 'running', agent: 'codex', slug: 'run', repo: projectDir };
  makeRun(projectDir, 'a-live', {
    'meta.json': JSON.stringify({ status: 'PASS' }),
    'status.json': JSON.stringify({ ...status, pid: process.pid }),
    heartbeat: '',
  });
  makeRun(projectDir, 'b-dead-with-meta', {
    'meta.json': JSON.stringify({ status: 'FAIL' }),
    'status.json': JSON.stringify({ ...status, pid: Number.MAX_SAFE_INTEGER }),
  });
  makeRun(projectDir, 'c-dead-without-meta', {
    'status.json': JSON.stringify({ ...status, pid: Number.MAX_SAFE_INTEGER }),
  });

  assert.deepEqual(projectRunRows(projectDir).map(({ verdict, live, keep }) => [verdict, live, keep]), [
    ['running', true, true],
    ['FAIL', false, false],
    ['abandoned', false, false],
  ]);
});

test('protects a stale running process and a worker writing after the run finishes', (t) => {
  const projectDir = fixture(t);
  const now = Date.now();
  const start = now - 60 * 60 * 1000;
  const pid = 42;
  const status = {
    pid, agent: 'codex', slug: 'run', repo: projectDir, process_started_at: new Date(start).toISOString(),
  };
  const running = makeRun(projectDir, 'a-stale', {
    'status.json': JSON.stringify({ ...status, state: 'running' }),
    heartbeat: '',
  });
  fs.utimesSync(path.join(running, 'heartbeat'), new Date(start), new Date(start));
  makeRun(projectDir, 'b-finished-worker', {
    'status.json': JSON.stringify({ ...status, state: 'finished' }),
  });
  const probes = [];
  const options = {
    now,
    kill: () => {},
    probe: (probedPid) => {
      probes.push(probedPid);
      return start;
    },
  };

  assert.deepEqual(projectRunRows(projectDir, options).map(({ verdict, live, keep }) => [verdict, live, keep]), [
    ['running', false, true],
    ['finished', false, true],
  ]);
  assert.deepEqual(probes, [pid, pid]);
});

test('display rows preserve every field except keep for both judges', (t) => {
  const projectDir = fixture(t);
  const now = Date.now();
  const start = now - 60 * 60 * 1000;
  const runningPid = 42;
  const finishedPid = 43;
  const status = (state, pid, startedAt = start) => JSON.stringify({
    state, pid, agent: 'codex', slug: 'run', repo: projectDir, order_id: 'order-1',
    process_started_at: new Date(startedAt).toISOString(),
  });
  makeRun(projectDir, 'a-finished', { 'status.json': status('finished', finishedPid, start - 60_000) });
  makeRun(projectDir, 'b-failed', {
    'status.json': status('finished', null), 'meta.json': '{"status":"FAIL"}',
  });
  makeRun(projectDir, 'c-abandoned', { 'status.json': status('running', Number.MAX_SAFE_INTEGER) });
  const running = makeRun(projectDir, 'd-running', {
    'status.json': status('running', runningPid), heartbeat: '',
  });
  fs.utimesSync(path.join(running, 'heartbeat'), new Date(start), new Date(start));
  makeRun(projectDir, 'e-unreadable', { 'status.json': '{broken', 'meta.json': '{broken' });
  makeRun(projectDir, 'f-live', { 'status.json': status('running', process.pid), heartbeat: '' });

  const probe = t.mock.fn(() => start);
  const options = { now, kill: () => {}, probe };
  const orderRows = (dir, mode) => projectOrderRunRows(dir, 'order-1', mode);
  for (const judge of [projectRunRows, orderRows]) {
    probe.mock.resetCalls();
    const ordinary = judge(projectDir, options);
    assert.deepEqual(ordinary.map(({ verdict, live, keep }) => [verdict, live, keep]), [
      ['finished', false, false], ['FAIL', false, false], ['abandoned', false, false],
      ['running', false, true], [null, false, false], ['running', true, true],
    ]);
    assert.deepEqual(probe.mock.calls.map(({ arguments: [pid] }) => pid), [finishedPid, runningPid]);

    probe.mock.resetCalls();
    const display = judge(projectDir, { ...options, displayOnly: true });
    assert.deepEqual(display, ordinary.map((row) => ({ ...row, keep: true })));
    assert.deepEqual(probe.mock.calls.map(({ arguments: [pid] }) => pid), [runningPid]);
  }
});

test('protects a run when a liveness judge throws', (t) => {
  const projectDir = fixture(t);
  const dir = makeRun(projectDir, 'run', {
    'status.json': JSON.stringify({ state: 'running', pid: Number.MAX_SAFE_INTEGER }),
  });
  const originalExists = fs.existsSync;
  const metaFile = path.join(dir, 'meta.json');
  const judge = t.mock.method(fs, 'existsSync', (file) => {
    if (file === metaFile) throw new Error('Cannot check the meta artifact');
    return originalExists(file);
  });

  const [row] = projectRunRows(projectDir);

  assert.equal(judge.mock.calls.some(({ error }) => error?.message === 'Cannot check the meta artifact'), true);
  assert.equal(row.live, false);
  assert.equal(row.keep, true);
});
