// Plan_85 D35 covers worker generation checks across activation, resolution, and retirement.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { activateBinding, retireLaunch } from '../../src/home/lib/runner/git-binding.mjs';
import { IDENTITY, NOW, REPLACEMENT_START, WORKER, assertResolution, fixture, readIndex, refused } from './git-binding-fixture.mjs';

test('D35 activation requires a valid worker generation', async () => {
  const f = await fixture();
  const original = fs.readFileSync(f.launchFile);
  for (const worker of [undefined, null, {}, { ...WORKER, pid: 0 }, { ...WORKER, pid: 1.5 },
    { ...WORKER, processStartedAt: Infinity }, { ...WORKER, processStartedAt: String(WORKER.processStartedAt) }]) {
    await assert.rejects(activateBinding({ ...f.activation, worker }), /Invalid git binding field: worker/);
  }
  assert.deepEqual(fs.readFileSync(f.launchFile), original);
});

test('D35 refuses missing or malformed worker generations on a live launch', async () => {
  const f = await fixture();
  const launch = readJsonFileSync(f.launchFile);
  for (const worker of [undefined, { ...WORKER, processStartedAt: null }]) {
    fs.writeFileSync(f.launchFile, JSON.stringify({ ...launch, worker }), 'utf8');
    assertResolution(f, refused('corrupt-binding'));
  }
});

test('D35 refuses a live PID with a different process start', async () => {
  const f = await fixture();
  assertResolution(f, refused('stale-binding'), { identity: { ...IDENTITY, probe: () => REPLACEMENT_START } });
});

test('D35 refuses an inconclusive worker start probe', async () => {
  const f = await fixture();
  assertResolution(f, refused('stale-binding'), { identity: { ...IDENTITY, probe: () => null } });
});

test('D35 refuses a mismatched worker start with a fresh heartbeat', async () => {
  const f = await fixture();
  const heartbeat = path.join(f.runDir, HEARTBEAT_FILE);
  fs.writeFileSync(heartbeat, `${NOW.getTime()}\n`, 'utf8');
  fs.utimesSync(heartbeat, NOW, NOW);
  assertResolution(f, refused('stale-binding'), { identity: { ...IDENTITY, probe: () => REPLACEMENT_START } });
});

test('D35 refuses a recorded verdict while the worker is alive and status is running', async () => {
  const f = await fixture();
  fs.writeFileSync(path.join(f.runDir, 'meta.json'), JSON.stringify({ status: 'FAIL' }), 'utf8');
  assertResolution(f, refused('stale-binding'));
});

test('D35 keeps the first worker generation through reactivation and retirement', async () => {
  const f = await fixture();
  const replacement = { ...WORKER, processStartedAt: REPLACEMENT_START };
  assert.deepEqual(await activateBinding({ ...f.activation, worker: replacement }), { ok: true });
  const expected = { ok: true, record: f.record, digest: f.digest, launchId: f.record.launchId, runDir: f.runDir };
  assertResolution(f, expected);
  assertResolution(f, refused('stale-binding'), { identity: { ...IDENTITY, probe: () => REPLACEMENT_START } });

  const registration = readIndex(f);
  await retireLaunch({ stateDir: f.stateDir, launchId: f.record.launchId, now: NOW });
  assert.deepEqual(readJsonFileSync(f.launchFile).worker, WORKER);
  fs.writeFileSync(f.registrationFile, JSON.stringify(registration), 'utf8');
  assertResolution(f, refused('retired-binding'));
});
