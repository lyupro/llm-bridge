/** Checks that OW-147 prune decisions stay bound to the collected run records. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPruneSnapshot, projectRunRows } from '../../src/home/lib/meta/run-rows.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const deadStatus = { state: 'finished', pid: 42 };
const sampledStart = Date.parse('2026-07-01T10:20:30.000Z');

function makeProject() {
  const projectDir = path.join(makeTempTree('prune-snapshot-'), 'project');
  fs.mkdirSync(projectDir);
  return projectDir;
}

function writeStatus(runDir, status) {
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify(status), 'utf8');
}

function makeRun(projectDir, name, status) {
  const runDir = path.join(projectDir, name);
  fs.mkdirSync(runDir);
  writeStatus(runDir, status);
  return runDir;
}

function mockStartSampler(t, implementation) {
  const spawn = t.mock.method(childProcess, 'spawnSync', implementation);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  return spawn;
}

function mockGoneWorkers(t) {
  t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error('worker has exited'), { code: 'ESRCH' });
  });
  return mockStartSampler(t, () => ({ status: 0, stdout: '' }));
}

test('recheckRun keeps a changed record when both workers are gone', (t) => {
  const spawn = mockGoneWorkers(t);
  const projectDir = makeProject();
  const runDir = makeRun(projectDir, 'changed', deadStatus);
  const snapshot = createPruneSnapshot([projectDir]);
  assert.deepEqual(snapshot.recheckRun(runDir), { keep: false });

  writeStatus(runDir, { ...deadStatus, pid: 43 });

  assert.deepEqual(snapshot.recheckRun(runDir), { keep: true });
  assert.equal(spawn.mock.callCount(), 0);
});

test('projectRunRows keeps changed and newly appeared records with gone workers', (t) => {
  const spawn = mockGoneWorkers(t);
  const projectDir = makeProject();
  const changedDir = makeRun(projectDir, 'changed', deadStatus);
  makeRun(projectDir, 'unchanged', deadStatus);
  const snapshot = createPruneSnapshot([projectDir]);
  assert.deepEqual(projectRunRows(projectDir, { pruneSnapshot: snapshot }).map(({ keep }) => keep), [false, false]);

  writeStatus(changedDir, { ...deadStatus, pid: 43 });
  makeRun(projectDir, 'new', deadStatus);

  const rows = projectRunRows(projectDir, { pruneSnapshot: snapshot });
  assert.deepEqual(rows.map(({ run, live, keep }) => [run, live, keep]), [
    ['changed', false, true],
    ['new', false, true],
    ['unchanged', false, false],
  ]);
  assert.equal(spawn.mock.callCount(), 0);
});

test('snapshot probe rejects a different folder, PID or status even for sampled PIDs', (t) => {
  const time = process.platform === 'win32' ? '2026-07-01T10:20:30.0000000Z' : 'Wed Jul 1 10:20:30 2026';
  t.mock.method(process, 'kill', () => {});
  const spawn = mockStartSampler(t, () => ({ status: 0, stdout: `42 ${time}\n43 ${time}\n` }));
  const projectDir = makeProject();
  const status = { state: 'finished', pid: 42 };
  const otherStatus = { ...status, pid: 43 };
  const runDir = makeRun(projectDir, 'first', status);
  const otherDir = makeRun(projectDir, 'second', otherStatus);
  const snapshot = createPruneSnapshot([projectDir]);

  assert.equal(snapshot.probe(42, { runDir, status }), sampledStart);
  assert.equal(snapshot.probe(43, { runDir: otherDir, status: otherStatus }), sampledStart);
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual({
    differentFolder: snapshot.probe(42, { runDir: otherDir, status }),
    differentPid: snapshot.probe(43, { runDir, status }),
    differentStatus: snapshot.probe(42, { runDir, status: { ...status, state: 'running' } }),
  }, { differentFolder: null, differentPid: null, differentStatus: null });
});

const earlierHolderCase = 'snapshot recheck and project rows keep a running worker when the sample saw an earlier PID holder';
test(earlierHolderCase, (t) => {
  if (process.argv[2] !== '--earlier-holder-child') {
    // OW-149 D2 gives this command its own slot after the preceding sample case.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const args = isolatedNodeArgs(makeAccountProfile(), [
      `--test-name-pattern=^${earlierHolderCase}$`, fileURLToPath(import.meta.url), '--earlier-holder-child',
    ]);
    const result = childProcess.spawnSync(process.execPath, args, {
      env, encoding: 'utf8', windowsHide: true, timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return;
  }
  const time = process.platform === 'win32' ? '2026-07-01T10:20:30.0000000Z' : 'Wed Jul 1 10:20:30 2026';
  const kill = t.mock.method(process, 'kill', () => {});
  const spawn = mockStartSampler(t, () => ({ status: 0, stdout: `42 ${time}\n` }));
  const projectDir = makeProject();
  const status = {
    state: 'running', pid: 42, process_started_at: sampledStart + 60_000,
    agent: 'codex', slug: 'worker', repo: projectDir,
  };
  const runDir = makeRun(projectDir, 'worker', status);
  const snapshot = createPruneSnapshot([projectDir]);
  assert.equal(snapshot.probe(42, { runDir, status }), sampledStart);

  assert.deepEqual(snapshot.recheckRun(runDir), { keep: true });
  const [row] = projectRunRows(projectDir, { pruneSnapshot: snapshot });
  assert.equal(row.keep, true);
  assert.equal(row.live, true);
  assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[42, 0], [42, 0], [42, 0]]);
  assert.equal(spawn.mock.callCount(), 1);
});

test('snapshot keeps a deleted and replaced run at the same path with identical files', async (t) => {
  const spawn = mockGoneWorkers(t);
  const projectDir = makeProject();
  const runDir = makeRun(projectDir, 'run', deadStatus);
  publishRunId(runDir, '12345678-9abc-4def-8abc-123456789abc');
  const snapshot = createPruneSnapshot([projectDir]);
  assert.deepEqual(snapshot.recheckRun(runDir), { keep: false });

  // OW-147 binds to the directory itself. Allocate the copy while the original still owns its inode.
  const replacement = path.join(path.dirname(projectDir), 'replacement');
  fs.cpSync(runDir, replacement, { recursive: true });
  const originalInode = fs.lstatSync(runDir, { bigint: true }).ino;
  await removeTempTree(runDir);
  fs.renameSync(replacement, runDir);
  assert.notEqual(fs.lstatSync(runDir, { bigint: true }).ino, originalInode);

  assert.deepEqual(snapshot.recheckRun(runDir), { keep: true });
  const [row] = projectRunRows(projectDir, { pruneSnapshot: snapshot });
  assert.equal(row.keep, true);
  assert.equal(spawn.mock.callCount(), 0);
});
