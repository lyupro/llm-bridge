/** Verifies the installed home's order filter and unknown membership rows (OW-098 D13). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { liveRunsAmong } from '../../src/home/hooks/live-runs.mjs';
import { readRunAttemptId } from '../../src/home/lib/meta/run-attempt-id.mjs';
import {
  buildRunRegistrationV1, RUN_REGISTRATION_FILE, runRegistrationBytes,
} from '../../src/home/lib/meta/run-registration-record.mjs';
import {
  projectOrderRunRows, projectRunRows, RUN_ROWS_ORDER_FILTER,
} from '../../src/home/lib/meta/run-rows.mjs';
import { SETTLEMENT_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { closeRunSettlement } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

function fixture(t) {
  const root = makeTempTree('order-run-rows-');
  t.after(() => removeTempTree(root));
  return root;
}

function makeRun(projectDir, name, files = {}) {
  const dir = path.join(projectDir, name);
  fs.mkdirSync(dir);
  for (const [file, value] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  }
  return dir;
}

function makeSealedRun(projectDir, orderId) {
  const dir = makeRun(projectDir, '2026-12-10_214000.rid1_run', {
    'status.json': { state: 'finished', status: 'OK', settlement_generation: 1, order_id: 'B' },
    'meta.json': { status: 'OK' },
  });
  const runId = '12345678-9abc-4def-8abc-123456789abc';
  publishRunId(dir, runId);
  const registration = buildRunRegistrationV1({
    version: 1, runId, settlementGeneration: 1, orderId, phase: '7.7c1', agent: 'codex',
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

test('publishes the order filter capability at version 1', () => {
  assert.equal(RUN_ROWS_ORDER_FILTER, 1);
});

test('keeps matches and unknown membership in folder order with one status read per folder', (t) => {
  const projectDir = fixture(t);
  const matching = makeRun(projectDir, 'e-matching', {
    'status.json': { order_id: ' order-1 ', state: 'finished', phase: 'status-phase' },
    'meta.json': { order_id: 'foreign', agent: 'codex-build', status: 'PASS', tokens: 12, phase: 'meta-phase' },
  });
  const missingStatus = makeRun(projectDir, 'd-missing-status', {
    'meta.json': { order_id: 'foreign', status: 'FAIL' },
  });
  const malformed = makeRun(projectDir, 'c-malformed', { 'status.json': '{broken' });
  const missingId = makeRun(projectDir, 'b-missing-id', { 'status.json': { state: 'finished' } });
  const foreign = makeRun(projectDir, 'a-order-1', {
    'status.json': { order_id: 'foreign', state: 'finished' },
    'meta.json': { order_id: 'order-1', status: 'PASS' },
  });
  const blankId = makeRun(projectDir, 'f-blank-id', { 'status.json': { order_id: '  ' } });
  const nonStringId = makeRun(projectDir, 'g-non-string-id', { 'status.json': { order_id: 42 } });
  fs.writeFileSync(path.join(projectDir, 'plain.txt'), 'plain file', 'utf8');

  const row = (dir, fields = {}, classification = {}) => ({
    run: path.basename(dir), dir, agent: null, verdict: null, tokens: null, timestamp: null,
    live: false, order_id: null, phase: null, keep: false, ...fields,
    schema: 1, runId: readRunAttemptId({ runDir: dir }).runId, orderId: fields.order_id ?? null,
    lifecycle: 'indeterminate', outcome: null, outcomeReason: 'closure_unproven', endCause: null,
    repositoryIdentity: {
      version: null, gitCommonDir: null, rootCommits: null,
      reason: dir === malformed || dir === missingStatus ? 'undetermined' : 'legacy',
    },
    ...classification,
  });
  const unrecognized = { lifecycle: 'terminal', outcomeReason: 'unrecognized' };
  const expected = [
    row(foreign, { verdict: 'PASS', order_id: 'foreign' }, unrecognized),
    row(missingId, { verdict: 'finished' }, { lifecycle: 'terminal', outcomeReason: 'absent' }),
    row(malformed, {}, { outcomeReason: 'invalid' }),
    row(missingStatus, { verdict: 'FAIL' }, { outcomeReason: 'absent' }),
    row(matching, { agent: 'codex-build', verdict: 'PASS', tokens: 12, order_id: 'order-1', phase: 'meta-phase' },
      unrecognized),
    row(blankId),
    row(nonStringId),
  ];
  const unfiltered = projectRunRows(projectDir);
  assert.deepEqual(unfiltered, expected);

  const read = t.mock.method(fs, 'readFileSync');
  const rows = projectOrderRunRows(projectDir, ' order-1 ');

  assert.deepEqual(rows, unfiltered.slice(1));
  assert.deepEqual(
    read.mock.calls.map(({ arguments: [file] }) => file)
      .filter((file) => typeof file === 'string' && path.basename(file) === 'status.json'),
    expected.map(({ dir }) => path.join(dir, 'status.json')),
  );
});

test('selects by the published order and reads the settlement once for selection and projection', (t) => {
  const projectDir = fixture(t);
  const dir = makeSealedRun(projectDir, 'A');
  const read = t.mock.method(fs, 'readFileSync');

  const rows = projectOrderRunRows(projectDir, 'A');

  assert.deepEqual(rows.map(({ order_id, orderId }) => [order_id, orderId]), [['A', 'A']]);
  assert.equal(read.mock.calls.filter(({ arguments: [file] }) => file === path.join(dir, SETTLEMENT_FILE)).length, 1);
  assert.deepEqual(projectOrderRunRows(projectDir, 'B'), []);
});

test('includes a published null order for every order even when status has an order', (t) => {
  const projectDir = fixture(t);
  makeSealedRun(projectDir, null);

  for (const id of ['A', 'B']) {
    const rows = projectOrderRunRows(projectDir, id);
    assert.deepEqual(rows.map(({ order_id, orderId }) => [order_id, orderId]), [[null, null]]);
  }
});

test('returns first pass, continuation, retry and both advisor phases for one order', (t) => {
  const projectDir = fixture(t);
  const passes = [
    ['a-first', { agent: 'codex-build' }],
    ['b-continue', { agent: 'codex-build', continued_from: 'a-first' }],
    ['c-retry', { agent: 'codex-build', retry_of: 'b-continue' }],
    ['d-scope', { agent: 'codex-advisor', phase: 'scope' }],
    ['e-advise', { agent: 'codex-advisor', phase: 'advise', continued_from: 'd-scope' }],
  ];
  for (const [name, status] of passes) {
    makeRun(projectDir, name, { 'status.json': { order_id: 'order-1', state: 'finished', ...status } });
  }

  assert.deepEqual(
    projectOrderRunRows(projectDir, 'order-1').map(({ run, phase }) => [run, phase]),
    passes.map(([name, { phase }]) => [name, phase ?? null]),
  );
});

test('returns an empty list for an empty project or exclusively foreign ids', (t) => {
  const projectDir = fixture(t);
  assert.deepEqual(projectOrderRunRows(projectDir, 'order-1'), []);

  makeRun(projectDir, 'case-mismatch', { 'status.json': { order_id: 'Order-1' } });
  makeRun(projectDir, 'unrelated', { 'status.json': { order_id: 'order-2' } });
  assert.deepEqual(projectOrderRunRows(projectDir, 'order-1'), []);
  assert.deepEqual(projectOrderRunRows(projectDir, 'Order-1').map(({ run }) => run), ['case-mismatch']);
});

test('throws for a missing project on the order path and keeps the unfiltered listing lenient', (t) => {
  const projectDir = path.join(fixture(t), 'missing');
  assert.throws(() => projectOrderRunRows(projectDir, 'order-1'), { code: 'ENOENT' });
  assert.deepEqual(projectRunRows(projectDir), []);
});

test('rejects blank and non-string order ids', (t) => {
  const projectDir = fixture(t);
  for (const id of ['', ' \t\n', null, undefined, 42, {}]) {
    assert.throws(() => projectOrderRunRows(projectDir, id), TypeError);
  }
});

test('probes a matching live folder and never probes a foreign live folder', (t) => {
  const projectDir = fixture(t);
  const status = { state: 'running', agent: 'codex-build', slug: 'task', repo: projectDir };
  for (const [name, order_id, pid] of [['a-foreign', 'order-2', 42], ['b-matching', 'order-1', 43]]) {
    makeRun(projectDir, name, { 'status.json': { ...status, order_id, pid }, heartbeat: '' });
  }
  const kill = t.mock.method(process, 'kill', () => {});

  const [foreign, matching] = projectRunRows(projectDir);
  assert.equal(foreign.live, true);
  assert.equal(matching.live, true);
  kill.mock.resetCalls();

  assert.deepEqual(projectOrderRunRows(projectDir, 'order-1'), [matching]);
  assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[43, 0]]);
});

test('scans supplied folders using cached statuses and skips unreadable status files', (t) => {
  const projectDir = fixture(t);
  const status = { state: 'running', agent: 'codex-build', slug: 'task', repo: projectDir, pid: process.pid };
  const cached = makeRun(projectDir, 'cached', { heartbeat: '' });
  const readable = makeRun(projectDir, 'readable', { 'status.json': status, heartbeat: '' });
  const unreadable = makeRun(projectDir, 'unreadable', { 'status.json': '{broken' });
  const skipped = makeRun(projectDir, 'skipped', { 'status.json': status, heartbeat: '' });
  const statusByDir = new Map([[cached, status], [skipped, null]]);

  assert.deepEqual(liveRunsAmong([cached, unreadable, skipped, readable], { statusByDir }), [
    { dir: cached, status },
    { dir: readable, status },
  ]);
});

test('protects every kept row when the scoped live scan throws', (t) => {
  const projectDir = fixture(t);
  const broken = makeRun(projectDir, 'a-broken', {
    'status.json': {
      state: 'running', agent: 'codex-build', slug: 'task', repo: projectDir,
      pid: Number.MAX_SAFE_INTEGER, order_id: 'order-1',
    },
  });
  makeRun(projectDir, 'b-finished', { 'status.json': { state: 'finished' } });
  const originalExists = fs.existsSync;
  const metaFile = path.join(broken, 'meta.json');
  const judge = t.mock.method(fs, 'existsSync', (file) => {
    if (file === metaFile) throw new Error('Cannot check the meta artifact');
    return originalExists(file);
  });

  assert.deepEqual(
    projectOrderRunRows(projectDir, 'order-1').map(({ run, verdict, live, keep }) => [run, verdict, live, keep]),
    [['a-broken', null, false, true], ['b-finished', 'finished', false, true]],
  );
  assert.equal(judge.mock.calls.filter(({ error }) => error?.message === 'Cannot check the meta artifact').length, 2);
});
