/** Verifies the installed home's run rows and deletion protection. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { projectRunRows, RUN_ROW_KEYS, RUN_ROWS_PROTOCOL } from '../../src/home/lib/meta/run-rows.mjs';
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

test('publishes a frozen and ordered row contract at protocol version 1', () => {
  assert.deepEqual(RUN_ROW_KEYS, [
    'run', 'path', 'agent', 'verdict', 'tokens', 'size', 'live', 'order_id', 'phase',
  ]);
  assert.equal(Object.isFrozen(RUN_ROW_KEYS), true);
  assert.equal(RUN_ROWS_PROTOCOL, 1);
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
    },
    {
      run: path.basename(damaged), dir: damaged, agent: null, verdict: null,
      tokens: null, timestamp: '2026-08-05_120000', live: false,
      order_id: null, phase: null, keep: false,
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
