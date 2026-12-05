/** Verifies the hook-side definition of a live run: pid plus a fresh progress heartbeat. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { liveRuns } from '../../src/home/hooks/live-runs.mjs';
import { HEARTBEAT_FILE, HEARTBEAT_STALE_MS } from '../../src/home/lib/heartbeat.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const runningStatus = {
  state: 'running',
  pid: process.pid,
  agent: 'codex-build',
  slug: 'heartbeat-test',
  repo: '/repo',
};

function writeRun(runs, name, status) {
  const dir = path.join(runs, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'status.json'), `${JSON.stringify(status)}\n`);
  return dir;
}

function makeRun() {
  const runs = makeTempTree('codex-live-runs-');
  return { runs, dir: writeRun(runs, 'run1', runningStatus) };
}

function setHeartbeatAge(dir, age) {
  const heartbeat = path.join(dir, HEARTBEAT_FILE);
  fs.writeFileSync(heartbeat, 'progress\n');
  const at = new Date(Date.now() - age);
  fs.utimesSync(heartbeat, at, at);
}

test('a live pid with a stale heartbeat is not live to the hooks', () => {
  const { runs, dir } = makeRun();
  setHeartbeatAge(dir, HEARTBEAT_STALE_MS + 1_000);
  assert.deepEqual(liveRuns(runs), []);
});

test('a live pid with a heartbeat below the threshold stays live during silence', () => {
  const { runs, dir } = makeRun();
  setHeartbeatAge(dir, HEARTBEAT_STALE_MS - 1_000);
  assert.equal(liveRuns(runs).length, 1);
});

test('a pre-Plan_20 running record without a heartbeat keeps its lock', () => {
  const { runs } = makeRun();
  assert.equal(liveRuns(runs).length, 1);
});

test('strict live scans exclude a run whose process identity is unconfirmed', () => {
  const { runs } = makeRun();
  assert.deepEqual(liveRuns(runs, { requireConfirmedIdentity: true }), []);
});

test('closed and malformed status records skip heartbeat stats in both modes', (t) => {
  const { runs, dir } = makeRun();
  setHeartbeatAge(dir, 0);
  const rejected = {
    closed: { ...runningStatus, state: 'done' },
    null: null,
    primitive: 'running',
    array: [],
    pid: { ...runningStatus, pid: String(process.pid) },
    agent: { ...runningStatus, agent: '' },
    slug: { ...runningStatus, slug: ' ' },
    repo: { ...runningStatus, repo: null },
  };
  const rejectedPaths = new Set(Object.entries(rejected).map(([name, status]) =>
    path.join(writeRun(runs, name, status), HEARTBEAT_FILE)));
  const stat = t.mock.method(fs, 'statSync');

  for (const requireConfirmedIdentity of [false, true]) {
    stat.mock.resetCalls();
    assert.deepEqual(liveRuns(runs, { requireConfirmedIdentity }).map((run) => run.dir), [dir]);
    const probedPaths = stat.mock.calls.map(({ arguments: [candidate] }) => candidate);
    assert.ok(probedPaths.includes(path.join(dir, HEARTBEAT_FILE)));
    assert.deepEqual(probedPaths.filter((candidate) => rejectedPaths.has(candidate)), []);
  }
});

test('heartbeat and process identity combinations preserve the live set in both modes', (t) => {
  const runs = makeTempTree('codex-live-runs-');
  const startedAt = '2026-01-01T00:00:00.000Z';
  const unreadablePaths = new Set();
  const identities = new Map();
  for (const heartbeat of ['fresh', 'stale', 'missing', 'unreadable']) {
    for (const [identity, signalError] of [['alive', null], ['dead', 'ESRCH'], ['unverified', 'EIO']]) {
      const name = `${heartbeat}-${identity}`;
      const pid = identities.size + 1;
      identities.set(pid, { name, signalError });
      const dir = writeRun(runs, name, { ...runningStatus, pid, process_started_at: startedAt });
      if (heartbeat === 'missing') continue;
      setHeartbeatAge(dir, heartbeat === 'stale' ? HEARTBEAT_STALE_MS + 1_000 : 0);
      if (heartbeat === 'unreadable') unreadablePaths.add(path.join(dir, HEARTBEAT_FILE));
    }
  }
  const statSync = fs.statSync;
  t.mock.method(fs, 'statSync', (candidate, ...args) => {
    if (unreadablePaths.has(candidate)) throw Object.assign(new Error('unreadable heartbeat'), { code: 'EACCES' });
    return statSync(candidate, ...args);
  });
  const kill = t.mock.method(process, 'kill', (pid) => {
    const { signalError } = identities.get(pid);
    if (signalError) throw Object.assign(new Error('signal probe failed'), { code: signalError });
  });
  // A missing heartbeat can still lead to a confirmed identity through the start-time probe.
  const spawn = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: startedAt }));
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  const modes = [
    { requireConfirmedIdentity: false, live: ['fresh-alive', 'fresh-unverified', 'missing-alive', 'missing-unverified'] },
    { requireConfirmedIdentity: true, live: ['fresh-alive'] },
  ];
  for (const { requireConfirmedIdentity, live } of modes) {
    kill.mock.resetCalls();
    const actual = liveRuns(runs, { requireConfirmedIdentity }).map(({ dir }) => path.basename(dir));
    assert.deepEqual(actual.sort(), live);
    const judged = kill.mock.calls.map(({ arguments: [pid] }) => identities.get(pid).name);
    const fresh = ['fresh-alive', 'fresh-dead', 'fresh-unverified'];
    const missing = ['missing-alive', 'missing-dead', 'missing-unverified'];
    assert.deepEqual(judged.sort(), requireConfirmedIdentity ? fresh : [...fresh, ...missing]);
  }
});
