/** Verifies run-store discovery, measurements, fallback facts, and liveness. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { listProjectRunDetails, listProjectRuns, listProjects, recursiveSize } from '../../cli/runs-inventory.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { allLiveRuns, liveRuns } from '../../src/home/hooks/live-runs.mjs';
import { readRunAttemptId } from '../../src/home/lib/meta/run-attempt-id.mjs';
import * as runRows from '../../src/home/lib/meta/run-rows.mjs';

function fixture(t) {
  const root = makeTempTree('runs-inventory-');
  t.after(() => removeTempTree(root));
  return root;
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value));
}

function makeRun(root, project, run, files = {}) {
  const dir = path.join(root, project, run);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), value);
  }
  return dir;
}

test('lists one measured summary per project and marks live runs', (t) => {
  const root = fixture(t);
  const finished = makeRun(root, 'alpha', '2026-08-04_090000_first', {
    'meta.json': JSON.stringify({
      agent: 'alpha-agent',
      status: 'PASS',
      tokens: 12,
      finished_at: '2026-08-04T09:00:00.000Z',
    }),
    'payload.txt': 'payload',
  });
  makeRun(root, 'alpha', '2026-08-05_090000_second', {
    'meta.json': JSON.stringify({
      agent: 'alpha-agent',
      status: 'FAIL',
      tokens: 8,
      finished_at: '2026-08-05T09:00:00.000Z',
    }),
  });
  const live = makeRun(root, 'beta', '2026-08-06_090000_live', {
    'meta.json': JSON.stringify({ agent: 'beta-agent', status: 'PASS', tokens: 3 }),
    'status.json': JSON.stringify({
      state: 'running',
      pid: process.pid,
      agent: 'beta-agent',
      slug: 'live',
      repo: root,
    }),
  });

  const rows = listProjects(root, runRows);

  assert.deepEqual(rows.map((row) => row.project), ['alpha', 'beta']);
  assert.deepEqual(rows[0], {
    project: 'alpha',
    runs: 2,
    size: recursiveSize(path.join(root, 'alpha')),
    totalTokens: 20,
    liveNow: 0,
    lastRun: '2026-08-05T09:00:00.000Z',
  });
  assert.deepEqual(rows[1], {
    project: 'beta',
    runs: 1,
    size: recursiveSize(path.join(root, 'beta')),
    totalTokens: 3,
    liveNow: 1,
    lastRun: '2026-08-06_090000',
  });
  assert.equal(recursiveSize(finished), fs.statSync(path.join(finished, 'meta.json')).size
    + fs.statSync(path.join(finished, 'payload.txt')).size);
  assert.equal(fs.existsSync(live), true);
});

test('summaries measure run payloads once and report unreadable project size as null', (t) => {
  const root = fixture(t);
  const dir = makeRun(root, 'project', 'run', { 'payload.txt': 'run data' });
  const payload = path.join(dir, 'payload.txt');
  fs.writeFileSync(path.join(root, 'project', 'project.txt'), 'project data', 'utf8');
  const originalLstat = fs.lstatSync;
  let unreadable = false;
  const lstat = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (unreadable && file === payload) throw Object.assign(new Error('Cannot read payload'), { code: 'EACCES' });
    return originalLstat(file, ...args);
  });

  assert.equal(listProjects(root, runRows)[0].size, Buffer.byteLength('run dataproject data'));
  assert.equal(lstat.mock.calls.filter(({ arguments: [file] }) => file === payload).length, 1);

  unreadable = true;
  assert.equal(listProjects(root, runRows)[0].size, null);
});

test('JSON run rows carry an absolute existing path even when the store root is relative', (t) => {
  const root = fixture(t);
  const dir = makeRun(root, 'project', 'finished', {
    'meta.json': JSON.stringify({ agent: 'codex-build', status: 'PASS', tokens: 12, phase: 'review' }),
    'status.json': JSON.stringify({ order_id: 'OW-098' }),
  });

  const [row] = JSON.parse(JSON.stringify(listProjectRuns(path.relative(process.cwd(), root), 'project', runRows)));

  assert.equal(path.isAbsolute(row.path), true);
  assert.equal(row.path, path.resolve(dir));
  assert.equal(fs.statSync(row.path).isDirectory(), true);
  assert.deepEqual(Object.keys(row), [
    'run', 'path', 'agent', 'verdict', 'tokens', 'size', 'live', 'order_id', 'phase',
    'schema', 'runId', 'orderId', 'lifecycle', 'outcome', 'outcomeReason', 'endCause', 'repositoryIdentity',
  ]);
  assert.equal(row.order_id, 'OW-098');
  assert.equal(row.orderId, 'OW-098');
  assert.equal(row.phase, 'review');
});

test('uses status facts when meta is missing and keeps unreadable runs as unknown rows', (t) => {
  const root = fixture(t);
  const fallback = makeRun(root, 'legacy', '2026-08-05_110000_fallback', {
    'status.json': JSON.stringify({
      state: 'finished',
      agent: 'legacy-agent',
      started_at: '2026-08-05T11:00:00.000Z',
    }),
  });
  const damaged = makeRun(root, 'legacy', '2026-08-05_120000_damaged', {
    'meta.json': '{not json',
    'status.json': '[not an object]',
  });

  const rows = listProjectRuns(root, 'legacy', runRows);

  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    run: '2026-08-05_110000_fallback',
    path: path.resolve(fallback),
    agent: 'legacy-agent',
    verdict: 'finished',
    tokens: null,
    size: recursiveSize(path.join(root, 'legacy', '2026-08-05_110000_fallback')),
    live: false,
    order_id: null,
    phase: null,
    schema: 1,
    runId: readRunAttemptId({ runDir: fallback }).runId,
    orderId: null,
    lifecycle: 'terminal',
    outcome: null,
    outcomeReason: 'absent',
    endCause: null,
    repositoryIdentity: { version: null, gitCommonDir: null, rootCommits: null, reason: 'legacy' },
  });
  assert.deepEqual(rows[1], {
    run: '2026-08-05_120000_damaged',
    path: path.resolve(damaged),
    agent: null,
    verdict: null,
    tokens: null,
    size: recursiveSize(damaged),
    live: false,
    order_id: null,
    phase: null,
    schema: 1,
    runId: readRunAttemptId({ runDir: damaged }).runId,
    orderId: null,
    lifecycle: 'indeterminate',
    outcome: null,
    outcomeReason: 'invalid',
    endCause: null,
    repositoryIdentity: { version: null, gitCommonDir: null, rootCommits: null, reason: 'undetermined' },
  });
  assert.equal(path.isAbsolute(rows[1].path), true);
  assert.equal(fs.statSync(rows[1].path).isDirectory(), true);
});

test('returns null for an unknown project without throwing', (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'known'), { recursive: true });

  assert.equal(listProjectRuns(root, 'missing', runRows), null);
  assert.equal(listProjectRunDetails(root, 'missing', runRows), null);
});

test('requires both judge members even when the store has no projects', (t) => {
  const root = fixture(t);
  const readers = [
    [listProjects, [root]],
    [listProjectRuns, [root, 'missing']],
    [listProjectRunDetails, [root, 'missing']],
  ];
  for (const [read, args] of readers) {
    const missingRows = { name: 'TypeError', message: /projectRunRows/ };
    assert.throws(() => read(...args), missingRows);
    assert.throws(() => read(...args, { RUN_ROW_KEYS: [] }), missingRows);
    assert.throws(() => read(...args, { projectRunRows: runRows.projectRunRows }), {
      name: 'TypeError', message: /RUN_ROW_KEYS/,
    });
  }
});

test('rejects missing, extra, and duplicate judge rows with the project and both counts', (t) => {
  const root = fixture(t);
  makeRun(root, 'project', 'first');
  makeRun(root, 'project', 'second');
  const cases = [
    [{ run: 'first' }],
    [{ run: 'first' }, { run: 'second' }, { run: 'extra' }],
    [{ run: 'first' }, { run: 'first' }],
    [{ run: 'first' }, { run: 'extra' }],
  ];
  for (const rows of cases) {
    const judge = { RUN_ROW_KEYS: runRows.RUN_ROW_KEYS, projectRunRows: () => rows };
    const error = new RegExp(`"project".*2 run folders.*${rows.length} judge rows.*Run llm-bridge update\\.$`);
    assert.throws(() => listProjects(root, judge), error);
    assert.throws(() => listProjectRuns(root, 'project', judge), error);
    assert.throws(() => listProjectRunDetails(root, 'project', judge), error);
  }
});

test('preserves judge details and projects public keys in the supplied order', (t) => {
  const root = fixture(t);
  const dir = makeRun(root, 'project', 'run', { 'payload.txt': 'data' });
  const facts = { run: 'run', keep: true, dir: 'judge-dir', timestamp: 'judge-timestamp' };
  const judge = {
    RUN_ROW_KEYS: ['size', 'run', 'path'],
    projectRunRows: () => [facts],
  };

  assert.deepEqual(listProjectRunDetails(root, 'project', judge), [
    { ...facts, path: path.resolve(dir), size: 4 },
  ]);
  const [row] = listProjectRuns(root, 'project', judge);
  assert.deepEqual(Object.keys(row), ['size', 'run', 'path']);
  for (const key of ['keep', 'dir', 'timestamp']) {
    assert.equal(Object.hasOwn(row, key), false);
  }
});

test('prune details keep the ordinary deletion judgment for finished runs', (t) => {
  const root = fixture(t);
  makeRun(root, 'project', 'gone', {
    'status.json': JSON.stringify({ state: 'finished', pid: Number.MAX_SAFE_INTEGER }),
  });
  makeRun(root, 'project', 'writing', {
    'status.json': JSON.stringify({ state: 'finished', pid: process.pid }), heartbeat: '',
  });
  const projectRunRows = t.mock.fn(runRows.projectRunRows);
  const judge = { ...runRows, projectRunRows };

  assert.deepEqual(listProjectRunDetails(root, 'project', judge).map(({ run, keep }) => [run, keep]), [
    ['gone', false], ['writing', true],
  ]);
  const projectDir = path.join(root, 'project');
  assert.deepEqual(projectRunRows.mock.calls.map((call) => call.arguments), [[projectDir]]);

  listProjectRuns(root, 'project', judge);
  assert.deepEqual(projectRunRows.mock.calls[1].arguments, [projectDir, { displayOnly: true }]);
});

test('reports a dead running record without meta as abandoned without counting it live', (t) => {
  const root = fixture(t);
  makeRun(root, 'project', '2026-09-16_232216_abandoned', {
    'status.json': JSON.stringify({
      state: 'running',
      pid: Number.MAX_SAFE_INTEGER,
      agent: 'codex-build',
      slug: 'abandoned',
      repo: root,
    }),
  });

  const [row] = listProjectRuns(root, 'project', runRows);

  assert.equal(row.verdict, 'abandoned');
  assert.equal(row.live, false);
  assert.equal(listProjects(root, runRows)[0].liveNow, 0);
});

test('keeps meta verdict ahead of a dead running record', (t) => {
  const root = fixture(t);
  makeRun(root, 'project', '2026-09-16_232216_abandoned', {
    'status.json': JSON.stringify({
      state: 'running',
      pid: Number.MAX_SAFE_INTEGER,
      agent: 'codex-build',
      slug: 'abandoned',
      repo: root,
    }),
    'meta.json': JSON.stringify({ status: 'FAIL' }),
  });

  const [row] = listProjectRuns(root, 'project', runRows);

  assert.equal(row.verdict, 'FAIL');
  assert.equal(row.live, false);
  assert.equal(listProjects(root, runRows)[0].liveNow, 0);
});

test('keeps missing and non-object status verdicts unknown', (t) => {
  const root = fixture(t);
  makeRun(root, 'project', 'missing');
  for (const [index, status] of [null, false, 42, 'running', []].entries()) {
    makeRun(root, 'project', `status-${index}`, {
      'status.json': JSON.stringify(status),
    });
  }

  assert.deepEqual(listProjectRuns(root, 'project', runRows).map((row) => row.verdict), Array(6).fill(null));
  assert.equal(listProjects(root, runRows)[0].liveNow, 0);
});

test('the moved store git directory is not listed or addressable as a project', (t) => {
  const root = fixture(t);
  makeRun(root, '.git', 'objects');
  makeRun(root, 'real-project', 'run');

  assert.deepEqual(listProjects(root, runRows).map((row) => row.project), ['real-project']);
  assert.equal(listProjectRuns(root, '.git', runRows), null);
  assert.equal(listProjectRuns(root, 'real-project', runRows).length, 1);
});

test('allLiveRuns skips git metadata while retaining real live projects', (t) => {
  const root = fixture(t);
  const files = {
    'status.json': JSON.stringify({
      state: 'running', pid: process.pid, agent: 'codex-build', slug: 'live', repo: root,
    }),
  };
  const fake = makeRun(root, '.git', 'fake-run', files);
  const real = makeRun(root, 'real-project', 'real-run', files);

  assert.deepEqual(liveRuns(path.join(root, '.git')).map(({ dir }) => dir), [fake]);
  assert.deepEqual(allLiveRuns(root).map(({ dir }) => dir), [real]);
});
