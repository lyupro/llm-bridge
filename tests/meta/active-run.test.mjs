/** Guards activeRun's handling of live build runs in the same worktree. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempTree } from '../temp-tree.mjs';
import { activeRun, writeStatus } from '../../src/home/lib/meta/run-state.mjs';
import { HEARTBEAT_STALE_MS } from '../../src/home/lib/heartbeat.mjs';
import { DEAD_PID, setHeartbeatAge } from './test-fixtures.mjs';

test('activeRun keeps a pre-Plan_20 build run without heartbeat live', () => {
  const runsRoot = makeTempTree('codex-runs-');
  const runDir = path.join(runsRoot, 'build-alive');
  fs.mkdirSync(runDir);
  writeStatus(runDir, { state: 'running', pid: process.pid, repo: '/repo/a', agent: 'codex-build' });

  assert.equal(activeRun(runsRoot, '/repo/a'), 'build-alive');
});

// Two writing runs in one worktree is the 2026-08-05 incident. A stalled run still owns the
// tree while its process can wake up; the operator ends it with `stop`, which kills it first.
test('activeRun still refuses a second writing run while the pid lives', () => {
  const runsRoot = makeTempTree('codex-runs-');
  const runDir = path.join(runsRoot, 'build-stalled');
  fs.mkdirSync(runDir);
  writeStatus(runDir, { state: 'running', pid: process.pid, repo: '/repo/a', agent: 'codex-build' });
  setHeartbeatAge(runDir, HEARTBEAT_STALE_MS + 1_000);

  assert.equal(activeRun(runsRoot, '/repo/a'), 'build-stalled');
});

test('activeRun ignores a live build run against a different repo', () => {
  const runsRoot = makeTempTree('codex-runs-');
  const runDir = path.join(runsRoot, 'build-alive');
  fs.mkdirSync(runDir);
  writeStatus(runDir, { state: 'running', pid: process.pid, repo: '/repo/a', agent: 'codex-build' });

  assert.equal(activeRun(runsRoot, '/repo/zzz'), null);
});

test('activeRun ignores a live scout run when asked about a build', () => {
  const runsRoot = makeTempTree('codex-runs-');
  const runDir = path.join(runsRoot, 'scout-alive');
  fs.mkdirSync(runDir);
  writeStatus(runDir, { state: 'running', pid: process.pid, repo: '/repo/a', agent: 'codex-scout' });

  assert.equal(activeRun(runsRoot, '/repo/a'), null);
});

test('activeRun ignores a running entry whose pid is dead', () => {
  const runsRoot = makeTempTree('codex-runs-');
  const runDir = path.join(runsRoot, 'build-dead');
  fs.mkdirSync(runDir);
  writeStatus(runDir, { state: 'running', pid: DEAD_PID, repo: '/repo/b', agent: 'codex-build' });

  assert.equal(activeRun(runsRoot, '/repo/b'), null);
});
