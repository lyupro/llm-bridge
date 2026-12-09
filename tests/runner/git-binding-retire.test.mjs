import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { AGENTS } from '../../src/home/lib/agents.mjs';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import {
  GIT_READ_PROTOCOL,
  activateBinding,
  encodeBindingRecord,
  gitReadRegistryDir,
  newBindingToken,
  resolveBinding,
  retireLaunch,
  tokenKey,
} from '../../src/home/lib/runner/git-binding.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const NOW = '2026-12-06T20:00:00.000Z';
const LATER = '2026-12-06T20:15:00.000Z';
const EXPIRES = '2026-12-06T21:00:00.000Z';
const HOME_ID = 'installed-home';
const RETIRED = { ok: false, reason: 'retired-binding' };
const WORKER = { pid: process.pid, processStartedAt: Date.parse(NOW) };

function fixture() {
  const root = makeTempTree('git-binding-retire-');
  const stateDir = path.join(root, 'state');
  const registryDir = gitReadRegistryDir(stateDir);
  const runDir = path.join(root, 'run');
  const recordFile = path.join(runDir, 'git-binding.json');
  const token = newBindingToken();
  const launchId = 'retirable launch';
  const key = tokenKey(token);
  const launchHash = createHash('sha256').update(launchId).digest('hex');
  const launchFile = path.join(registryDir, `launch-${launchHash}.json`);
  const registrationFile = path.join(registryDir, `${key}.json`);
  const record = {
    protocolVersion: GIT_READ_PROTOCOL,
    launchId,
    homeId: HOME_ID,
    superproject: root,
    role: Object.keys(AGENTS).find((agent) => !AGENTS[agent].writes),
    phase: null,
    grant: { paths: { kind: 'whole' }, operations: ['status'], target: { kind: 'uncommitted' }, history: null },
    expiresAt: EXPIRES,
  };
  const { bytes, digest } = encodeBindingRecord(record);
  fs.mkdirSync(runDir);
  fs.writeFileSync(recordFile, bytes);
  return {
    root, stateDir, registryDir, runDir, recordFile, launchFile, registrationFile, key, record,
    activation: { stateDir, token, runDir, recordFile, digest, launchId, expiresAt: EXPIRES, worker: WORKER },
    retirement: { stateDir, launchId, now: NOW },
    lookup: { stateDir, token, expectedHomeId: HOME_ID, now: NOW, liveness: () => ({ state: 'running' }),
      identity: { probe: () => WORKER.processStartedAt } },
  };
}

function refused(reason) {
  return { ok: false, outcome: 'git-evidence-unavailable', reason };
}

test('D32 activates in the installed registry and D33 refuses a surviving registration', async () => {
  const f = fixture();
  assert.equal(f.registryDir, path.join(f.root, 'state', 'git-read-bindings'));
  assert.deepEqual(await activateBinding(f.activation), { ok: true });
  assert.deepEqual(readJsonFileSync(f.launchFile), {
    launchId: f.record.launchId, tokenKey: f.key, retiredAt: null, worker: WORKER,
  });
  assert.deepEqual(resolveBinding(f.lookup), {
    ok: true, record: f.record, digest: f.activation.digest, launchId: f.record.launchId, runDir: f.runDir,
  });
  assert.deepEqual(fs.readdirSync(f.root).sort(), ['run', 'state']);
  assert.deepEqual(fs.readdirSync(f.runDir), [path.basename(f.recordFile)]);
  assert.deepEqual(fs.readdirSync(f.stateDir), ['git-read-bindings']);
  assert.deepEqual(fs.readdirSync(f.registryDir).sort(), [path.basename(f.registrationFile), path.basename(f.launchFile)].sort());

  const registration = fs.readFileSync(f.registrationFile);
  await retireLaunch(f.retirement);
  assert.deepEqual(fs.readdirSync(f.registryDir), [path.basename(f.launchFile)]);
  fs.writeFileSync(f.registrationFile, registration);
  const liveness = () => assert.fail('D33 checks retirement before liveness');
  assert.deepEqual(resolveBinding({ ...f.lookup, liveness }), refused('retired-binding'));
});

test('retirement before activation writes only a tombstone and permanently blocks activation', async () => {
  const f = fixture();
  await retireLaunch(f.retirement);
  const launch = fs.readFileSync(f.launchFile);
  assert.deepEqual(readJsonFileSync(f.launchFile), { launchId: f.record.launchId, tokenKey: null, retiredAt: NOW });
  assert.deepEqual(await activateBinding(f.activation), RETIRED);
  assert.deepEqual(fs.readFileSync(f.launchFile), launch);
  assert.deepEqual(fs.readdirSync(f.registryDir), [path.basename(f.launchFile)]);
});

test('a second retirement preserves the original time and retries registration cleanup', async () => {
  const f = fixture();
  await activateBinding(f.activation);
  const registration = fs.readFileSync(f.registrationFile);
  await retireLaunch(f.retirement);
  fs.writeFileSync(f.registrationFile, registration);
  await retireLaunch({ ...f.retirement, now: LATER });
  assert.deepEqual(readJsonFileSync(f.launchFile), {
    launchId: f.record.launchId, tokenKey: f.key, retiredAt: NOW, worker: WORKER,
  });
  assert.equal(fs.existsSync(f.registrationFile), false);
});

test('retirement between the two activation writes leaves no registration', async () => {
  const f = fixture();
  const result = await activateBinding(f.activation, {
    async afterLaunchPublished() {
      assert.equal(readJsonFileSync(f.launchFile).tokenKey, f.key);
      assert.equal(fs.existsSync(f.registrationFile), false);
      await retireLaunch(f.retirement);
    },
  });
  assert.deepEqual(result, RETIRED);
  assert.deepEqual(readJsonFileSync(f.launchFile), {
    launchId: f.record.launchId, tokenKey: f.key, retiredAt: NOW, worker: WORKER,
  });
  assert.equal(fs.existsSync(f.registrationFile), false);
});

test('overlapping activation and retirement leave the launch retired', async () => {
  const f = fixture();
  await Promise.all([activateBinding(f.activation), retireLaunch(f.retirement)]);
  assert.equal(readJsonFileSync(f.launchFile).retiredAt, NOW);
  assert.equal(fs.existsSync(f.registrationFile), false);
  assert.deepEqual(await activateBinding(f.activation), RETIRED);
});

test('a missing or unreadable launch record makes its registration corrupt', async (t) => {
  const f = fixture();
  await activateBinding(f.activation);
  const readFileSync = fs.readFileSync;
  const read = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === f.launchFile) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return readFileSync(file, ...args);
  });
  assert.deepEqual(resolveBinding(f.lookup), refused('corrupt-binding'));
  read.mock.restore();
  fs.unlinkSync(f.launchFile);
  assert.deepEqual(resolveBinding(f.lookup), refused('corrupt-binding'));
});

test('registry operations refuse paths outside the installed state registry before writing', async () => {
  const f = fixture();
  for (const [overrides, error] of [
    [{ registryDir: f.runDir }, /Invalid git binding field: registryDir/],
    [{ stateDir: path.join(f.root, 'outside') }, /Invalid git binding field: stateDir/],
  ]) {
    await assert.rejects(activateBinding({ ...f.activation, ...overrides }), error);
    await assert.rejects(retireLaunch({ ...f.retirement, ...overrides }), error);
    assert.throws(() => resolveBinding({ ...f.lookup, ...overrides }), error);
  }
  assert.deepEqual(fs.readdirSync(f.root), ['run']);
  assert.deepEqual(fs.readdirSync(f.runDir), [path.basename(f.recordFile)]);
});
