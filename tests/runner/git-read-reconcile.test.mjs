import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { activateBinding, gitReadRegistryDir, retireLaunch } from '../../src/home/lib/runner/git-binding.mjs';
import { reconcileGitReadLaunches } from '../../src/home/lib/runner/git-read-reconcile.mjs';
import { markLaunchRetiring } from '../../src/home/lib/runner/git-read-retire-marker.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { fixture, IDENTITY, NOW, REPLACEMENT_START } from './git-binding-fixture.mjs';

const DEAD = { kill() { throw Object.assign(new Error('worker has exited'), { code: 'ESRCH' }); } };

function sweep(f, options) {
  return reconcileGitReadLaunches({ stateDir: f.stateDir, now: () => NOW, identity: IDENTITY, ...options });
}

function closeRun(f) {
  fs.writeFileSync(path.join(f.runDir, 'status.json'), JSON.stringify({ state: 'finished' }), 'utf8');
}

function withRegistry(f, stateDir) {
  const registryDir = gitReadRegistryDir(stateDir);
  return {
    ...f, stateDir, registryDir, activation: { ...f.activation, stateDir },
    launchFile: path.join(registryDir, path.basename(f.launchFile)),
    registrationFile: path.join(registryDir, path.basename(f.registrationFile)),
  };
}

async function assertRetired(f, retiredAt = NOW.toISOString()) {
  assert.equal(readJsonFileSync(f.launchFile).retiredAt, retiredAt);
  assert.equal(fs.existsSync(f.registrationFile), false);
  assert.deepEqual(await activateBinding(f.activation), { ok: false, reason: 'retired-binding' });
  assert.equal(fs.existsSync(f.registrationFile), false);
}

function assertActive(f) {
  assert.equal(readJsonFileSync(f.launchFile).retiredAt, null);
  assert.equal(fs.existsSync(f.registrationFile), true);
}

function mark(f) {
  markLaunchRetiring({ stateDir: f.stateDir, launchId: f.record.launchId, now: NOW });
}

test('D35 retries an already-closed run after a previous retirement could not write the tombstone', async (t) => {
  const f = await fixture();
  closeRun(f);
  const renameSync = fs.renameSync;
  const denyTombstone = t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === f.launchFile) throw Object.assign(new Error('tombstone write denied'), { code: 'EACCES' });
    return renameSync(source, target);
  });
  try {
    await assert.rejects(retireLaunch({ stateDir: f.stateDir, launchId: f.record.launchId, now: NOW }), /tombstone write denied/);
    assertActive(f);
  } finally {
    denyTombstone.mock.restore();
  }

  assert.deepEqual(await sweep(f), { retired: [f.record.launchId], failures: [] });
  await assertRetired(f);
});

test('D35 completes retirement for a marked launch even while its worker lives', async () => {
  const f = await fixture();
  mark(f);
  assertActive(f);
  assert.deepEqual(await sweep(f), { retired: [f.record.launchId], failures: [] });
  await assertRetired(f);
});

test('D35 retires a running record once meta.json has a verdict', async () => {
  const f = await fixture();
  fs.writeFileSync(path.join(f.runDir, 'meta.json'), JSON.stringify({ status: 'FAIL' }), 'utf8');
  assert.deepEqual(await sweep(f), { retired: [f.record.launchId], failures: [] });
  await assertRetired(f);
});

test('D35 retires a launch whose worker generation is dead', async () => {
  const f = await fixture();
  assert.deepEqual(await sweep(f, { identity: DEAD }), { retired: [f.record.launchId], failures: [] });
  await assertRetired(f);
});

test('D35 retires a reused PID despite a fresh heartbeat', async () => {
  const f = await fixture();
  const heartbeat = path.join(f.runDir, HEARTBEAT_FILE);
  fs.writeFileSync(heartbeat, 'progress\n', 'utf8');
  fs.utimesSync(heartbeat, NOW, NOW);
  const identity = { ...IDENTITY, probe: () => REPLACEMENT_START };
  assert.deepEqual(await sweep(f, { identity }), { retired: [f.record.launchId], failures: [] });
  await assertRetired(f);
});

test('D35 retires a dead worker whose activation crashed before publishing its registration', async () => {
  const f = withRegistry(await fixture(), path.join(makeTempTree('git-read-reconcile-'), 'state'));
  await assert.rejects(activateBinding(f.activation, {
    afterLaunchPublished() { throw new Error('registration publication interrupted'); },
  }), /registration publication interrupted/);
  assert.equal(readJsonFileSync(f.launchFile).retiredAt, null);
  assert.equal(fs.existsSync(f.registrationFile), false);
  assert.deepEqual(await sweep(f, { identity: DEAD }), { retired: [f.record.launchId], failures: [] });
  await assertRetired(f);
});

test('D35 leaves a running launch with an unverified generation untouched', async () => {
  const f = await fixture();
  const identity = { ...IDENTITY, probe: () => null };
  assert.deepEqual(await sweep(f, { identity }), { retired: [], failures: [] });
  assertActive(f);
});

test('D35 reports a busy lock, preserves the launch, and retries it on the next sweep', async () => {
  const f = await fixture();
  closeRun(f);
  assert.deepEqual(await sweep(f, { retire: async () => { throw new Error('launch lock is busy'); } }), {
    retired: [], failures: [{ launchId: f.record.launchId, message: 'launch lock is busy' }],
  });
  assertActive(f);
  assert.deepEqual(await sweep(f), { retired: [f.record.launchId], failures: [] });
  await assertRetired(f);
});

test('D35 retries registration removal and preserves the tombstone after a real unlink failure', async (t) => {
  const f = await fixture();
  closeRun(f);
  const unlinkSync = fs.unlinkSync;
  const denyUnlink = t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === f.registrationFile) throw Object.assign(new Error('registration unlink denied'), { code: 'EACCES' });
    return unlinkSync(file);
  });
  try {
    assert.deepEqual(await sweep(f), {
      retired: [], failures: [{ launchId: f.record.launchId, message: 'registration unlink denied' }],
    });
    assert.equal(readJsonFileSync(f.launchFile).retiredAt, NOW.toISOString());
    assert.equal(fs.existsSync(f.registrationFile), true);
  } finally {
    denyUnlink.mock.restore();
  }
  assert.deepEqual(await sweep(f, { now: () => new Date(NOW.getTime() + 1_000) }), {
    retired: [f.record.launchId], failures: [],
  });
  await assertRetired(f);
  assert.deepEqual(await sweep(f), { retired: [], failures: [] });
});

test('D35 continues retiring other launches after the first retirement fails', async () => {
  const f = await fixture();
  const other = withRegistry(await fixture({ launchId: 'launch-2' }), f.stateDir);
  assert.deepEqual(await activateBinding(other.activation), { ok: true });
  for (const launch of [f, other]) closeRun(launch);

  const attempts = [];
  const result = await sweep(f, {
    async retire(options) {
      attempts.push(options.launchId);
      if (attempts.length === 1) throw new Error('retirement interrupted');
      await retireLaunch(options);
    },
  });
  const [failed, retired] = attempts.map((id) => [f, other].find((launch) => launch.record.launchId === id));
  assert.equal(attempts.length, 2);
  assert.deepEqual(result, {
    retired: [retired.record.launchId],
    failures: [{ launchId: failed.record.launchId, message: 'retirement interrupted' }],
  });
  assertActive(failed);
  await assertRetired(retired);
});

test('D35 reports an unreadable launch record and leaves its registration in place', async () => {
  const f = await fixture();
  fs.writeFileSync(f.launchFile, '{', 'utf8');
  const result = await sweep(f, { retire: assert.fail });
  assert.deepEqual(result.retired, []);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].launchId, path.basename(f.launchFile));
  assert.match(result.failures[0].message, /cannot parse/);
  assert.equal(fs.existsSync(f.registrationFile), true);
});

test('D35 treats an absent registry as empty and reports a registry that cannot be listed', async () => {
  const stateDir = path.join(makeTempTree('git-read-reconcile-'), 'state');
  assert.deepEqual(await sweep({ stateDir }), { retired: [], failures: [] });

  fs.mkdirSync(stateDir);
  fs.writeFileSync(gitReadRegistryDir(stateDir), '', 'utf8');
  const result = await sweep({ stateDir });
  assert.deepEqual(result.retired, []);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].launchId, null);
  assert.match(result.failures[0].message, /\S/);
});
