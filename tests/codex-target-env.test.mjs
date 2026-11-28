import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { buildCodexTargetEnv } from '../src/home/lib/codex-target-env.mjs';
import { makeTempTree } from './temp-tree.mjs';

const invalid = { code: 'ECODEXENV_PROFILE' };

function windowsOptions() {
  const root = makeTempTree('codex-target-env-');
  const platformRoot = process.platform === 'win32' ? root : `C:${root}`;
  return {
    platform: 'win32',
    inherited: {},
    codexHome: path.win32.join(platformRoot, 'codex-home'),
    profile: {
      schema: 1, id: 'test', names: ['SystemRoot', 'Absent', 'Empty'],
      path_dirs: ['node', 'git'].map((name) => path.win32.join(platformRoot, name)),
      set: { CODEX_MANAGED_PACKAGE_ROOT: platformRoot, CODEX_MANAGED_BY_NPM: '1' },
    },
  };
}

test('builds a frozen, JSON-stable environment with only profile values and required overrides', () => {
  const options = windowsOptions();
  options.inherited = {
    SYSTEMROOT: 'system', Empty: '', NotListed: 'drop', Path: 'drop', PATH: 'also drop',
    Openai_Api_Key: 'drop', codex_home: 'drop', PYTHONUTF8: '0', CODEX_MANAGED_BY_BUN: 'drop',
  };
  const actual = buildCodexTargetEnv(options);
  const expected = {
    SystemRoot: 'system', Empty: '', PATH: options.profile.path_dirs.join(';'),
    CODEX_HOME: options.codexHome, PYTHONUTF8: '1', ...options.profile.set,
  };
  assert.deepEqual(actual, expected);
  assert.ok(Object.isFrozen(actual));
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
  options.inherited = Object.fromEntries(Object.entries(options.inherited).reverse());
  assert.equal(JSON.stringify(buildCodexTargetEnv(options)), JSON.stringify(actual));
});

test('conflicting Windows aliases refuse and equal aliases use the profile spelling', () => {
  const options = windowsOptions();
  options.inherited = { SystemRoot: 'first', SYSTEMROOT: 'second' };
  assert.throws(() => buildCodexTargetEnv(options), { code: 'ECODEXENV_ALIAS' });
  options.inherited.SYSTEMROOT = 'first';
  const actual = buildCodexTargetEnv(options);
  assert.equal(actual.SystemRoot, 'first');
  assert.equal(Object.hasOwn(actual, 'SYSTEMROOT'), false);
});

test('POSIX looks up the exact inherited spelling and uses its PATH delimiter', () => {
  const profile = { schema: 1, id: 'test', names: ['Tool', 'TOOL'], path_dirs: ['/node', '/git'], set: {} };
  const actual = buildCodexTargetEnv({
    platform: 'linux', codexHome: '/codex', profile,
    inherited: { Tool: 'first', TOOL: 'second', tool: 'drop', PATH: '/unqualified' },
  });
  assert.deepEqual(actual, { Tool: 'first', TOOL: 'second', PATH: '/node:/git', CODEX_HOME: '/codex', PYTHONUTF8: '1' });
});

test('rejects each reserved or denied name in both profile fields regardless of casing', () => {
  const options = windowsOptions();
  for (const name of [
    'PATH', 'CODEX_HOME', 'PYTHONUTF8', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY',
    'CODEX_ACCESS_TOKEN', 'CODEX_CA_CERTIFICATE', 'CODEX_OSS_PROVIDER', 'CODEX_REFRESH_TOKEN_URL_OVERRIDE',
    'CODEX_REVOKE_TOKEN_URL_OVERRIDE', 'CODEX_APP_SERVER_LOGIN_CLIENT_ID', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'HTTP_PROXY', 'HTTPS_PROXY',
    'ALL_PROXY', 'NO_PROXY', 'WS_PROXY', 'WSS_PROXY',
  ]) {
    const lower = name.toLowerCase();
    for (const fields of [{ names: [lower] }, { set: { [lower]: 'value' } }]) {
      const profile = { ...options.profile, ...fields };
      assert.throws(() => buildCodexTargetEnv({ ...options, profile }), invalid, name);
    }
  }
});

test('launcher markers come only from fixed values and at most one managed-by marker is allowed', () => {
  const options = windowsOptions();
  for (const name of ['CODEX_MANAGED_PACKAGE_ROOT', 'CODEX_MANAGED_BY_NPM']) {
    const profile = { ...options.profile, names: [name] };
    assert.throws(() => buildCodexTargetEnv({ ...options, profile }), invalid);
  }
  const profile = { ...options.profile, set: { ...options.profile.set, CODEX_MANAGED_BY_BUN: '1' } };
  assert.throws(() => buildCodexTargetEnv({ ...options, profile }), invalid);
});

test('validates the exact profile shape, variable names, fixed values and absolute paths', () => {
  const options = windowsOptions();
  for (const fields of [
    { extra: true }, { schema: 2 }, { id: '' }, { names: 'SystemRoot' }, { names: [false] },
    { names: [''] }, { names: ['A=B'] }, { names: ['A\0B'] }, { names: ['Tool', 'TOOL'] },
    { set: [] }, { set: { '': 'value' } }, { set: { 'A=B': 'value' } }, { set: { 'A\0B': 'value' } },
    { set: { A: 1 } }, { set: { A: 'value\0' } }, { set: { [Symbol('A')]: 'value' } },
    { path_dirs: 'tools' }, { path_dirs: ['tools'] }, { path_dirs: ['C:tools'] }, { path_dirs: ['\\tools'] },
    { path_dirs: [`${options.codexHome};C:\\tools`] },
  ]) {
    assert.throws(() => buildCodexTargetEnv({ ...options, profile: { ...options.profile, ...fields } }), invalid);
  }
  const { set, ...incomplete } = options.profile;
  assert.throws(() => buildCodexTargetEnv({ ...options, profile: incomplete }), invalid);
  assert.throws(() => buildCodexTargetEnv({ ...options, codexHome: 'relative' }), invalid);
});
