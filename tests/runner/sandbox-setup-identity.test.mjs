/** Preserves OW-134 setup identity and fingerprint coverage independently of the old observation store. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  SANDBOX_PROBE_POLICY_REVISION, sandboxSetupIdentity, sandboxSetupKey, sandboxModeKey, sandboxSetupFingerprint,
} from '../../src/home/lib/runner/sandbox-setup-identity.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const setup = (codexHome) => ({ codexHome, host: 'test-host', user: 'test-user' });
const mode = {
  executable: 'test-codex.exe',
  version: 'test-version',
  backend: 'elevated',
  sandboxMode: 'workspace-write',
  policyRevision: SANDBOX_PROBE_POLICY_REVISION,
};

function fixture() {
  const tree = makeTempTree('sandbox-setup-identity-');
  const codexHome = path.join(tree, 'codex');
  const marker = path.join(codexHome, '.sandbox', 'setup_marker.json');
  const accounts = path.join(codexHome, '.sandbox-secrets', 'sandbox_users.json');
  for (const file of [marker, accounts]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture sentinel, deliberately not JSON', 'utf8');
  }
  return { tree, codexHome, marker, accounts };
}

test('setup identity canonicalizes aliases and resolves a missing default home', () => {
  const { tree, codexHome } = fixture();
  const alias = path.join(tree, 'codex-alias');
  fs.symlinkSync(codexHome, alias, 'junction');
  const expected = {
    codexHome: fs.realpathSync.native(codexHome), host: os.hostname(), user: os.userInfo().username,
  };
  const direct = sandboxSetupIdentity({ env: { CODEX_HOME: codexHome } });
  const aliased = sandboxSetupIdentity({ env: { CODEX_HOME: alias } });
  assert.deepEqual(direct, expected);
  assert.deepEqual(aliased, expected);
  assert.equal(sandboxSetupKey(aliased), sandboxSetupKey(direct));

  const homedir = path.relative(process.cwd(), codexHome);
  assert.deepEqual(sandboxSetupIdentity({ env: {}, homedir }), {
    ...expected, codexHome: path.resolve(homedir, '.codex'),
  });
});

test('setup digest uses the canonical home, case-insensitive host and user in a fixed order', () => {
  const { codexHome } = fixture();
  const identity = setup(codexHome);
  const setupKey = sandboxSetupKey(identity);
  assert.equal(sandboxSetupKey({ user: identity.user.toUpperCase(), host: identity.host.toUpperCase(), codexHome }), setupKey);
  for (const other of [{ codexHome: path.join(codexHome, 'other') }, { host: 'other' }, { user: 'other' }]) {
    assert.notEqual(sandboxSetupKey({ ...identity, ...other }), setupKey);
  }
  assert.throws(() => sandboxSetupKey({ ...identity, codexHome: 'relative' }), TypeError);
});

test('mode digest uses all five required fields in a fixed order', () => {
  const modeKey = sandboxModeKey(mode);
  const { executable, version, backend, sandboxMode, policyRevision } = mode;
  assert.equal(sandboxModeKey({ policyRevision, sandboxMode, backend, version, executable }), modeKey);
  for (const field of ['executable', 'version', 'backend', 'sandboxMode']) {
    assert.notEqual(sandboxModeKey({ ...mode, [field]: 'other' }), modeKey);
  }
  assert.equal(policyRevision, 1);
  assert.notEqual(sandboxModeKey({ ...mode, policyRevision: policyRevision + 1 }), modeKey);
  assert.throws(() => sandboxModeKey({ ...mode, policyRevision: undefined }), TypeError);
});

test('fingerprints contain only metadata and detect a touched or missing setup file', () => {
  const { codexHome, marker, accounts } = fixture();
  const stamp = (file) => {
    const { size, mtimeMs } = fs.statSync(file);
    return { size, mtimeMs };
  };
  const before = sandboxSetupFingerprint(codexHome);
  assert.deepEqual(before, { setupMarker: stamp(marker), sandboxUsers: stamp(accounts) });

  const modified = new Date(before.setupMarker.mtimeMs + 5000);
  fs.utimesSync(marker, modified, modified);
  const after = sandboxSetupFingerprint(codexHome);
  assert.notEqual(after.setupMarker.mtimeMs, before.setupMarker.mtimeMs);
  assert.deepEqual(after, { setupMarker: stamp(marker), sandboxUsers: before.sandboxUsers });

  fs.unlinkSync(accounts);
  assert.deepEqual(sandboxSetupFingerprint(codexHome), { setupMarker: after.setupMarker, sandboxUsers: 'missing' });
  fs.unlinkSync(marker);
  assert.deepEqual(sandboxSetupFingerprint(codexHome), { setupMarker: 'missing', sandboxUsers: 'missing' });
});

test('fingerprints identify a new generation when the marker contents grow', () => {
  const { codexHome, marker } = fixture();
  const before = sandboxSetupFingerprint(codexHome);
  fs.appendFileSync(marker, 'generation change', 'utf8');
  const after = sandboxSetupFingerprint(codexHome);
  assert.ok(after.setupMarker.size > before.setupMarker.size);
  assert.deepEqual(after.sandboxUsers, before.sandboxUsers);
});
