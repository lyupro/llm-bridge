/** Verifies directory identity for Plan_86 D1. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { codexHomeRootIdentity } from '../../src/home/lib/runner/codex-home-root.mjs';
import { makeTempTree } from '../temp-tree.mjs';

function fixture() {
  const homedir = makeTempTree('codex-home-root-');
  const repoRoot = path.join(homedir, '.codex');
  fs.mkdirSync(repoRoot);
  return { repoRoot, env: {}, homedir, childCwd: homedir };
}

test('matches the default home only for the same directory', () => {
  const input = fixture();
  const otherRepo = path.join(input.homedir, 'other');
  fs.mkdirSync(otherRepo);
  assert.equal(codexHomeRootIdentity(input).outcome, 'match');
  assert.equal(codexHomeRootIdentity({ ...input, repoRoot: otherRepo }).outcome, 'no-match');
});

test('uses the child environment for the empty and absolute CODEX_HOME cases', () => {
  const input = fixture();
  assert.equal(codexHomeRootIdentity({ ...input, env: { CODEX_HOME: '' } }).outcome, 'match');

  const customHome = path.join(input.homedir, 'custom-home');
  fs.mkdirSync(customHome);
  const result = codexHomeRootIdentity({
    ...input, repoRoot: customHome, env: { CODEX_HOME: customHome },
  });
  assert.equal(result.outcome, 'match');
  assert.equal(result.codexHome, fs.realpathSync.native(customHome));
});

test('leaves a relative home unresolved even when it points to the repo from the child cwd', () => {
  const input = fixture();
  const relativeHomes = ['.codex'];
  if (process.platform === 'win32') {
    relativeHomes.push(input.repoRoot.slice(path.parse(input.repoRoot).root.length - 1));
  }
  for (const codexHome of relativeHomes) {
    assert.deepEqual(codexHomeRootIdentity({ ...input, env: { CODEX_HOME: codexHome } }), {
      outcome: 'unknown', reason: 'relative-home', repoRoot: input.repoRoot, codexHome,
    });
  }
});

test('returns no-match for a missing home or a home that is a file', () => {
  const input = fixture();
  const missingHome = path.join(input.homedir, 'missing-home');
  assert.deepEqual(codexHomeRootIdentity({ ...input, env: { CODEX_HOME: missingHome } }), {
    outcome: 'no-match', reason: 'home-missing',
    repoRoot: fs.realpathSync.native(input.repoRoot), codexHome: missingHome,
  });

  const homeFile = path.join(input.homedir, 'home-file');
  fs.writeFileSync(homeFile, '', 'utf8');
  assert.deepEqual(codexHomeRootIdentity({ ...input, env: { CODEX_HOME: homeFile } }), {
    outcome: 'no-match', reason: 'home-not-directory',
    repoRoot: fs.realpathSync.native(input.repoRoot), codexHome: fs.realpathSync.native(homeFile),
  });
});

test('retains the input for a missing repository and resolves the home', () => {
  const input = fixture();
  const repoRoot = path.join(input.homedir, 'missing-repo') + path.sep;
  assert.deepEqual(codexHomeRootIdentity({ ...input, repoRoot }), {
    outcome: 'unknown', reason: 'repo-realpath-failed',
    repoRoot, codexHome: fs.realpathSync.native(input.repoRoot),
  });
});

test('retains the home input when native realpath fails for an existing directory', (t) => {
  const input = fixture();
  const codexHome = input.repoRoot + path.sep;
  const realpath = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', (target) => {
    if (target === codexHome) {
      throw Object.assign(new Error('Cannot resolve the home'), { code: 'ENOENT' });
    }
    return realpath(target);
  });

  assert.deepEqual(codexHomeRootIdentity({ ...input, env: { CODEX_HOME: codexHome } }), {
    outcome: 'unknown', reason: 'home-realpath-failed',
    repoRoot: realpath(input.repoRoot), codexHome,
  });
});

test('compares the same directory through alternate path spellings', () => {
  const input = fixture();
  const canonical = fs.realpathSync.native(input.repoRoot);
  const variants = [input.repoRoot + path.sep];
  if (process.platform === 'win32') {
    variants.push(input.repoRoot.split(path.sep).join('/'), path.join(input.homedir, '.CODEX'));
  }
  for (const repoRoot of variants) {
    const result = codexHomeRootIdentity({ ...input, repoRoot });
    assert.equal(result.outcome, 'match', repoRoot);
    assert.equal(result.repoRoot, fs.realpathSync.native(repoRoot));
    assert.equal(result.codexHome, canonical);
  }
});

test('follows a directory junction or symlink to the home', (t) => {
  const input = fixture();
  const link = path.join(input.homedir, 'home-link');
  try {
    fs.symlinkSync(input.repoRoot, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    t.skip(`Platform refuses to create the directory link: ${error.code}`);
    return;
  }
  const result = codexHomeRootIdentity({ ...input, repoRoot: link });
  const canonical = fs.realpathSync.native(input.repoRoot);
  assert.equal(result.outcome, 'match');
  assert.equal(result.repoRoot, canonical);
  assert.equal(result.codexHome, canonical);
});

test('excludes a nested repository and a sibling with the home prefix', () => {
  const input = fixture();
  const nested = path.join(input.repoRoot, 'skills', 'project');
  const sibling = input.repoRoot + '-backup';
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(sibling);

  assert.equal(codexHomeRootIdentity({ ...input, repoRoot: nested }).outcome, 'no-match');
  assert.equal(codexHomeRootIdentity({ ...input, repoRoot: sibling }).outcome, 'no-match');
});

test('requires both bigint device and inode to agree when directory IDs are available', (t) => {
  const input = fixture();
  const repoRoot = path.join(input.homedir, 'other');
  fs.mkdirSync(repoRoot);
  const canonicalRepo = fs.realpathSync.native(repoRoot);
  const stat = fs.statSync;
  let repoDevice = 2n;
  t.mock.method(fs, 'statSync', (target, options) => {
    assert.deepEqual(options, { bigint: true });
    const dev = target === canonicalRepo ? repoDevice : 1n;
    return Object.assign(stat(target, options), { dev, ino: 1n });
  });

  assert.equal(codexHomeRootIdentity(input).reason, 'same-directory-id');
  assert.equal(codexHomeRootIdentity({ ...input, repoRoot }).outcome, 'no-match');
  repoDevice = 1n;
  assert.equal(codexHomeRootIdentity({ ...input, repoRoot }).outcome, 'match');
});

test('uses exact realpath strings when either directory ID is unavailable', (t) => {
  const input = fixture();
  const repoRoot = path.join(input.homedir, 'other');
  fs.mkdirSync(repoRoot);
  const canonicalHome = fs.realpathSync.native(input.repoRoot);
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (target, options) => {
    const ino = target === canonicalHome ? 0n : 1n;
    return Object.assign(stat(target, options), { ino });
  });

  assert.deepEqual(codexHomeRootIdentity(input), {
    outcome: 'match', reason: 'same-realpath', repoRoot: canonicalHome, codexHome: canonicalHome,
  });
  assert.deepEqual(codexHomeRootIdentity({ ...input, repoRoot }), {
    outcome: 'unknown', reason: 'directory-id-unavailable',
    repoRoot: fs.realpathSync.native(repoRoot), codexHome: canonicalHome,
  });
});

test('preserves case distinctions in canonical paths with unavailable IDs', (t) => {
  const input = fixture();
  const repoRoot = path.join(input.homedir, 'other');
  fs.mkdirSync(repoRoot);
  const realpath = fs.realpathSync.native;
  const canonicalHome = realpath(input.repoRoot);
  const canonicalRepo = path.join(path.dirname(canonicalHome), '.CODEX');
  const stat = fs.statSync;

  // Plan_86 D1 requires exact case here even when the host fixture cannot create both case variants.
  t.mock.method(fs.realpathSync, 'native', (target) => target === repoRoot ? canonicalRepo : realpath(target));
  t.mock.method(fs, 'statSync', (target, options) => {
    if (target === canonicalRepo) return Object.assign(stat(repoRoot, options), { ino: undefined });
    return Object.assign(stat(target, options), { ino: 1n });
  });

  assert.deepEqual(codexHomeRootIdentity({ ...input, repoRoot }), {
    outcome: 'unknown', reason: 'directory-id-unavailable', repoRoot: canonicalRepo, codexHome: canonicalHome,
  });
});

test('leaves directory identity unknown when stat cannot confirm it after realpath', (t) => {
  const input = fixture();
  const repoRoot = path.join(input.homedir, 'other');
  fs.mkdirSync(repoRoot);
  const canonicalRepo = fs.realpathSync.native(repoRoot);
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (target, options) => {
    if (target === canonicalRepo) {
      throw Object.assign(new Error('Cannot inspect the directory'), { code: 'EACCES' });
    }
    return stat(target, options);
  });

  assert.equal(codexHomeRootIdentity({ ...input, repoRoot }).reason, 'repo-stat-failed');
  const result = codexHomeRootIdentity({ ...input, env: { CODEX_HOME: repoRoot } });
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.reason, 'home-stat-failed');
});
