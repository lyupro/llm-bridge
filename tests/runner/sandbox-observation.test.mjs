/** Verifies sandbox observation eligibility, atomic storage, revocation and setup lock isolation. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { SANDBOX_OBSERVATION_HOME_WRITES } from '../../scripts/home-write-inventory.mjs';
import { brandStateDir } from '../../src/home/lib/brand-home.mjs';
import {
  SANDBOX_PROBE_POLICY_REVISION,
  publishSandboxObservation,
  readSandboxObservation,
  revokeSandboxObservations,
  sandboxModeKey,
  sandboxSetupFingerprint,
  sandboxSetupKey,
  withSandboxSetupLock,
} from '../../src/home/lib/runner/sandbox-observation.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const setup = (codexHome) => ({ codexHome, host: 'test-host', user: 'test-user' });
const mode = {
  executable: 'test-codex.exe',
  version: 'test-version',
  backend: 'elevated',
  sandboxMode: 'workspace-write',
  policyRevision: SANDBOX_PROBE_POLICY_REVISION,
};
const observation = {
  outcome: 'alive',
  observedAt: '2026-12-11T18:00:00.000Z',
  runFolder: 'test-run',
  witness: { status: 'mismatch', detail: 'test witness π', samples: ['日本語'] },
};

function fixture(t) {
  const tree = makeTempTree('sandbox-observation-');
  t.after(() => removeTempTree(tree));
  const codexHome = path.join(tree, 'codex');
  const marker = path.join(codexHome, '.sandbox', 'setup_marker.json');
  const accounts = path.join(codexHome, '.sandbox-secrets', 'sandbox_users.json');
  for (const file of [marker, accounts]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture sentinel, deliberately not JSON', 'utf8');
  }
  const stateDir = brandStateDir(path.join(tree, 'bridge'));
  const setupKey = sandboxSetupKey(setup(codexHome));
  return {
    codexHome, marker, accounts,
    file: path.join(stateDir, 'sandbox-observations', `${setupKey}.json`),
    request: { stateDir, setupKey, modeKey: sandboxModeKey(mode), fingerprint: sandboxSetupFingerprint(codexHome) },
  };
}

test('setup and mode digests use all identity fields in a fixed order', (t) => {
  const { codexHome, request } = fixture(t);
  const { host, user } = setup(codexHome);
  assert.equal(sandboxSetupKey({ user: user.toUpperCase(), host: host.toUpperCase(), codexHome }), request.setupKey);
  for (const other of [{ codexHome: path.join(codexHome, 'other') }, { host: 'other' }, { user: 'other' }]) {
    assert.notEqual(sandboxSetupKey({ ...setup(codexHome), ...other }), request.setupKey);
  }
  assert.throws(() => sandboxSetupKey({ ...setup(codexHome), codexHome: 'relative' }), TypeError);
  const { executable, version, backend, sandboxMode, policyRevision } = mode;
  assert.equal(sandboxModeKey({ policyRevision, sandboxMode, backend, version, executable }), request.modeKey);
  for (const field of ['executable', 'version', 'backend', 'sandboxMode']) {
    assert.notEqual(sandboxModeKey({ ...mode, [field]: 'other' }), request.modeKey);
  }
  assert.equal(policyRevision, 1);
  assert.notEqual(sandboxModeKey({ ...mode, policyRevision: policyRevision + 1 }), request.modeKey);
  assert.throws(() => sandboxModeKey({ ...mode, policyRevision: undefined }), TypeError);
});

test('publish preserves the UTF-8 witness and hits only its mode and setup', (t) => {
  const { codexHome, file, request } = fixture(t);
  assert.deepEqual(publishSandboxObservation({ ...request, observation }), { state: 'published' });
  assert.deepEqual(readSandboxObservation(request), observation);
  assert.equal(readSandboxObservation({ ...request, modeKey: sandboxModeKey({ ...mode, backend: 'different' }) }), null);

  const setupKey = sandboxSetupKey({ ...setup(codexHome), user: 'different' });
  assert.equal(readSandboxObservation({ ...request, setupKey }), null);
  // Even a copy at the expected filename cannot cross a setup boundary.
  fs.copyFileSync(file, path.join(path.dirname(file), `${setupKey}.json`));
  assert.equal(readSandboxObservation({ ...request, setupKey }), null);
});

test('missing, corrupt and unsupported records miss and a newer record stays byte-identical', (t) => {
  const { file, request } = fixture(t);
  assert.equal(readSandboxObservation(request), null);
  publishSandboxObservation({ ...request, observation });
  const valid = JSON.parse(fs.readFileSync(file, 'utf8'));

  fs.writeFileSync(file, '{"schema":', 'utf8');
  assert.equal(readSandboxObservation(request), null);
  for (const record of [
    { ...valid, schema: 0 },
    { ...valid, modes: [] },
    { ...valid, modes: { [request.modeKey]: { ...observation, outcome: 'dead' } } },
    { ...valid, modes: { [request.modeKey]: { ...observation, witness: null } } },
  ]) {
    fs.writeFileSync(file, JSON.stringify(record), 'utf8');
    assert.equal(readSandboxObservation(request), null);
  }
  const newer = Buffer.from(`${JSON.stringify({ ...valid, schema: valid.schema + 1 }, null, 4)}\r\n`, 'utf8');
  fs.writeFileSync(file, newer);
  assert.equal(readSandboxObservation(request), null);
  assert.deepEqual(publishSandboxObservation({ ...request, observation }), { state: 'refused', reason: 'newer-schema' });
  assert.deepEqual(fs.readFileSync(file), newer);
});

test('fingerprints contain only file metadata and a touched or missing setup file invalidates a hit', (t) => {
  const { codexHome, marker, accounts, request } = fixture(t);
  const { size, mtimeMs } = fs.statSync(accounts);
  assert.deepEqual(request.fingerprint.sandboxUsers, { size, mtimeMs });
  assert.throws(() => publishSandboxObservation({ ...request, observation: { ...observation, outcome: 'dead' } }), TypeError);
  publishSandboxObservation({ ...request, observation });
  assert.deepEqual(readSandboxObservation(request), observation);

  const modified = new Date(request.fingerprint.setupMarker.mtimeMs + 5000);
  fs.utimesSync(marker, modified, modified);
  assert.equal(readSandboxObservation({ ...request, fingerprint: sandboxSetupFingerprint(codexHome) }), null);
  fs.unlinkSync(accounts);
  const partial = sandboxSetupFingerprint(codexHome);
  assert.equal(partial.sandboxUsers, 'missing');
  assert.equal(readSandboxObservation({ ...request, fingerprint: partial }), null);
  assert.deepEqual(publishSandboxObservation({ ...request, fingerprint: partial, observation }), {
    state: 'refused', reason: 'incomplete-fingerprint',
  });
  fs.unlinkSync(marker);
  const missing = sandboxSetupFingerprint(codexHome);
  assert.deepEqual(missing, { setupMarker: 'missing', sandboxUsers: 'missing' });
  assert.equal(readSandboxObservation({ ...request, fingerprint: missing }), null);
});

test('publishing a second mode keeps the first until the setup fingerprint changes', (t) => {
  const { codexHome, marker, request } = fixture(t);
  const otherMode = { ...request, modeKey: sandboxModeKey({ ...mode, sandboxMode: 'read-only' }) };
  const otherObservation = { ...observation, runFolder: 'second-run', witness: { status: 'timeout' } };
  publishSandboxObservation({ ...request, observation });
  publishSandboxObservation({ ...otherMode, observation: otherObservation });
  assert.deepEqual(readSandboxObservation(request), observation);
  assert.deepEqual(readSandboxObservation(otherMode), otherObservation);

  fs.appendFileSync(marker, 'generation change', 'utf8');
  const fingerprint = sandboxSetupFingerprint(codexHome);
  publishSandboxObservation({ ...otherMode, fingerprint, observation: otherObservation });
  assert.equal(readSandboxObservation({ ...request, fingerprint }), null);
  assert.deepEqual(readSandboxObservation({ ...otherMode, fingerprint }), otherObservation);
});

test('revoke removes every mode of one setup and is idempotent', (t) => {
  const { codexHome, file, request } = fixture(t);
  const otherMode = { ...request, modeKey: sandboxModeKey({ ...mode, version: 'different' }) };
  const otherSetup = { ...request, setupKey: sandboxSetupKey({ ...setup(codexHome), user: 'different' }) };
  revokeSandboxObservations(request);
  for (const target of [request, otherMode, otherSetup]) publishSandboxObservation({ ...target, observation });
  revokeSandboxObservations(request);
  revokeSandboxObservations(request);
  assert.equal(fs.existsSync(file), false);
  assert.equal(readSandboxObservation(request), null);
  assert.equal(readSandboxObservation(otherMode), null);
  assert.deepEqual(readSandboxObservation(otherSetup), observation);
});

test('the setup lock serializes the same setup while another setup proceeds', async (t) => {
  const { codexHome, request: { setupKey } } = fixture(t);
  const otherKey = sandboxSetupKey({ ...setup(codexHome), user: 'different' });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const first = withSandboxSetupLock(setupKey, async () => {
    calls.push('first entered');
    entered.resolve();
    await release.promise;
    calls.push('first leaving');
  }, { waitMs: 0 });
  // If the kernel rejects the initial acquisition, surface that error instead of waiting for entry.
  await Promise.race([entered.promise, first]);
  const second = withSandboxSetupLock(setupKey, () => {
    calls.push('second entered');
    return 'second result';
  }, { waitMs: 3000 });
  try {
    assert.equal(await withSandboxSetupLock(otherKey, () => 'independent', { waitMs: 0 }), 'independent');
    assert.deepEqual(calls, ['first entered']);
  } finally {
    release.resolve();
    await first;
  }
  assert.equal(await second, 'second result');
  assert.deepEqual(calls, ['first entered', 'first leaving', 'second entered']);
});

test('a waiter times out and a failing holder releases the setup lock', async (t) => {
  const { request: { setupKey } } = fixture(t);
  const failure = new Error('test callback failure');
  await assert.rejects(withSandboxSetupLock(setupKey, async () => {
    assert.deepEqual(
      await withSandboxSetupLock(setupKey, () => assert.fail('contended callback ran'), { waitMs: 40 }),
      { state: 'contended' },
    );
    throw failure;
  }, { waitMs: 0 }), failure);
  assert.equal(await withSandboxSetupLock(setupKey, () => 'released', { waitMs: 0 }), 'released');
});

test('sandbox observation writes are inventoried through registered home sinks', () => {
  const { module, artifact, sinks } = SANDBOX_OBSERVATION_HOME_WRITES;
  assert.equal(artifact, 'sandbox-observation');
  const source = fs.readFileSync(new URL(`../../${module}`, import.meta.url), 'utf8');
  for (const [sink, count] of Object.entries(sinks)) {
    assert.equal(source.split(`${sink}(`).length - 1, count, sink);
  }
});
