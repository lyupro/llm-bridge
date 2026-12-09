import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { activateBinding, gitReadRegistryDir, resolveBinding, tokenKey } from '../../src/home/lib/runner/git-binding.mjs';
import { gitRead } from '../../src/home/lib/runner/git-read.mjs';
import { launchRetirementMarked, markLaunchRetiring } from '../../src/home/lib/runner/git-read-retire-marker.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { IDENTITY, NOW, assertResolution, fixture, hash, refused } from './git-binding-fixture.mjs';

const RETIRED = { ok: false, reason: 'retired-binding' };

function markerFile({ stateDir, launchId }) {
  return path.join(gitReadRegistryDir(stateDir), `retire-${hash(launchId)}.json`);
}

function freshStateDir() {
  return path.join(makeTempTree('git-read-retire-marker-'), 'state');
}

test('writes a synchronous launch marker with no token material and preserves the first write', () => {
  const marker = { stateDir: freshStateDir(), launchId: 'launch to retire', now: NOW };
  const file = markerFile(marker);
  assert.equal(launchRetirementMarked(marker), false);

  markLaunchRetiring({ ...marker, token: 'bearer secret', tokenKey: 'bearer key' });
  assert.deepEqual(readJsonFileSync(file), { launchId: marker.launchId, markedAt: NOW.toISOString() });
  const original = fs.readFileSync(file);
  assert.equal(launchRetirementMarked(marker), true);

  markLaunchRetiring({ ...marker, now: NOW.getTime() + 1_000 });
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('a corrupt, foreign, or unreadable marker still retires its launch', (t) => {
  const marker = { stateDir: freshStateDir(), launchId: 'launch to retire', now: NOW };
  const file = markerFile(marker);
  markLaunchRetiring(marker);
  for (const contents of ['{', JSON.stringify({ launchId: 'another launch', markedAt: NOW.toISOString() })]) {
    fs.writeFileSync(file, contents, 'utf8');
    assert.equal(launchRetirementMarked(marker), true);
    markLaunchRetiring(marker);
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
  }

  const lstatSync = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (target === file) throw Object.assign(new Error('marker access denied'), { code: 'EACCES' });
    return lstatSync(target, ...args);
  });
  assert.equal(launchRetirementMarked(marker), true);
});

test('a failed marker write throws synchronously', (t) => {
  const marker = { stateDir: freshStateDir(), launchId: 'launch to retire', now: NOW };
  const file = markerFile(marker);
  const renameSync = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === file) throw Object.assign(new Error('marker publication denied'), { code: 'EACCES' });
    return renameSync(source, target);
  });
  assert.throws(() => markLaunchRetiring(marker), { code: 'EACCES' });
  assert.equal(launchRetirementMarked(marker), false);
});

test('a marker present before activation prevents launch publication', async () => {
  const f = await fixture();
  const activation = { ...f.activation, stateDir: freshStateDir() };
  const marker = { stateDir: activation.stateDir, launchId: activation.launchId, now: NOW };
  const directory = gitReadRegistryDir(marker.stateDir);
  markLaunchRetiring(marker);

  const result = await activateBinding(activation, {
    afterLaunchPublished: () => assert.fail('the marked launch must stay unpublished'),
  });
  assert.deepEqual(result, RETIRED);
  assert.deepEqual(fs.readdirSync(directory), [path.basename(markerFile(marker))]);
});

test('a marker published between activation writes causes registration cleanup', async (t) => {
  const f = await fixture();
  const activation = { ...f.activation, stateDir: freshStateDir() };
  const marker = { stateDir: activation.stateDir, launchId: activation.launchId, now: NOW };
  const directory = gitReadRegistryDir(marker.stateDir);
  const launch = path.join(directory, path.basename(f.launchFile));
  const registration = path.join(directory, path.basename(f.registrationFile));
  const publish = t.mock.method(fs, 'renameSync');

  const result = await activateBinding(activation, {
    afterLaunchPublished() {
      assert.equal(readJsonFileSync(launch).tokenKey, tokenKey(f.token));
      assert.equal(fs.existsSync(registration), false);
      markLaunchRetiring(marker);
    },
  });
  assert.deepEqual(result, RETIRED);
  assert.ok(publish.mock.calls.some(({ arguments: [, target] }) => target === registration));
  assert.equal(readJsonFileSync(launch).retiredAt, null);
  assert.equal(fs.existsSync(registration), false);
});

test('both lookup entry points refuse a marked live launch', async () => {
  const f = await fixture();
  const { launchId } = f.record;
  assertResolution(f, { ok: true, record: f.record, digest: f.digest, launchId, runDir: f.runDir });
  markLaunchRetiring({ stateDir: f.stateDir, launchId, now: NOW });
  assertResolution(f, refused('retired-binding'), {
    liveness: () => assert.fail('D35 checks the marker before probing liveness'),
  });
});

test('a marker appearing after successful lookup prevents every evidence call', async () => {
  const repo = makeTempTree('git-read-retire-repo-');
  const f = await fixture({
    superproject: repo,
    grant: { paths: { kind: 'whole' }, operations: ['status'], target: { kind: 'uncommitted' }, history: null },
  });
  const evidence = assert.fail;
  const result = gitRead({
    stateDir: f.stateDir, token: f.token, expectedHomeId: f.record.homeId, now: NOW,
    cwd: repo, operation: 'status', evidence,
    resolve(args) {
      const binding = resolveBinding({ ...args, identity: IDENTITY });
      assert.equal(binding.ok, true);
      markLaunchRetiring({ stateDir: args.stateDir, launchId: binding.launchId, now: NOW });
      return binding;
    },
  });
  assert.deepEqual(result, {
    ...refused('retired-binding'), operation: 'status',
    receipt: { launchId: f.record.launchId, digest: f.digest, protocolVersion: f.record.protocolVersion },
  });
});

test('a request that passed the D35 cutoff can finish after the marker is published', async () => {
  const repo = makeTempTree('git-read-retire-repo-');
  const f = await fixture({ superproject: repo });
  const args = {
    stateDir: f.stateDir, token: f.token, expectedHomeId: f.record.homeId, now: NOW,
    cwd: repo, operation: 'diff-base',
    resolve: (lookup) => resolveBinding({ ...lookup, identity: IDENTITY }),
  };
  const marker = { stateDir: f.stateDir, launchId: f.record.launchId, now: NOW };
  const result = gitRead({
    ...args,
    evidence() {
      markLaunchRetiring(marker);
      return { ok: true, output: 'finished evidence' };
    },
  });
  assert.deepEqual(result, {
    ok: true, operation: args.operation, output: 'finished evidence',
    receipt: { launchId: marker.launchId, digest: f.digest, protocolVersion: f.record.protocolVersion },
  });
  assert.equal(launchRetirementMarked(marker), true);
});
