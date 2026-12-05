import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { withTempTree } from '../temp-tree.mjs';
import { gitArgs, gitEnv, gitExecutable, runGit } from '../../src/home/lib/runner/git-exec.mjs';
import { git } from '../../src/home/lib/runner/git-state.mjs';

const windows = process.platform === 'win32';
const markerName = 'git-exec-marker';

function stdout(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function prepareRepo(repo) {
  stdout(runGit(repo, ['init', '--quiet']));
  const file = path.join(repo, 'tracked.txt');
  fs.writeFileSync(file, 'original\n', 'utf8');
  stdout(runGit(repo, ['add', '--', 'tracked.txt']));
  stdout(runGit(repo, ['-c', 'user.name=Git policy test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Initialize fixture']));
  fs.writeFileSync(file, 'modified\n', 'utf8');
}

function configureMarker(repo, key) {
  fs.writeFileSync(path.join(repo, 'write-marker.cjs'),
    `require('node:fs').writeFileSync('${markerName}', 'ran', 'utf8');\n`, 'utf8');
  const node = process.execPath.replaceAll(path.sep, '/').replaceAll("'", "'\\''");
  const command = `'${node}' write-marker.cjs`;
  stdout(runGit(repo, ['config', '--local', key, command]));
  return command;
}

function fixtureGit(repo, args, env = gitEnv()) {
  const executable = gitExecutable();
  assert.ok(executable, 'Git is required for the marker witness');
  return stdout(spawnSync(executable, ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, env }));
}

test('gitArgs applies the exact Plan_85 D25 Git flags', () => {
  assert.deepEqual(gitArgs('test repo', ['status', '--porcelain']), [
    '--no-pager',
    '-c', 'core.fsmonitor=false',
    '-c', `core.hooksPath=${windows ? 'NUL' : '/dev/null'}`,
    '-c', 'diff.external=',
    '-c', 'core.pager=cat',
    '-C', 'test repo',
    'status', '--porcelain',
  ]);
});

test('gitEnv replaces inherited Git settings and preserves other variables', () => {
  const original = Object.freeze({
    GiT_DIR: 'other repository',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_GLOBAL: 'other config',
    GIT_PAGER: 'other pager',
    HOME: 'operator home',
    Path: 'operator path',
    LC_ALL: 'C',
    GITHUB_TOKEN: 'unrelated fixture value',
  });
  assert.deepEqual(gitEnv(original), {
    HOME: 'operator home',
    Path: 'operator path',
    LC_ALL: 'C',
    GITHUB_TOKEN: 'unrelated fixture value',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
  });
});

test('relative PATH entries and Windows command shims cannot supply Git', () =>
  withTempTree('git-exec-path-', (tree) => {
    const relative = 'fake-bin';
    const bin = path.join(tree, relative);
    fs.mkdirSync(bin);
    if (windows) {
      fs.writeFileSync(path.join(bin, 'git.cmd'), '@exit /b 0\r\n', 'utf8');
      assert.equal(gitExecutable({ Path: bin, PATHEXT: '.CMD' }), null);
    }

    const fake = path.join(bin, windows ? 'git.exe' : 'git');
    fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n', { encoding: 'utf8', mode: 0o755 });
    assert.equal(gitExecutable({ Path: bin }), fake);
    if (windows) {
      assert.equal(gitExecutable({ Path: bin.slice(path.parse(bin).root.length - 1) }), null);
    }
    const previous = process.cwd();
    try {
      process.chdir(tree);
      assert.equal(gitExecutable({ Path: relative }), null);
      const missing = runGit(tree, ['status'], { env: { Path: relative } });
      assert.equal(missing.status, null);
      assert.equal(missing.error.code, 'ENOENT');
      assert.equal(missing.stdout, null);
      assert.equal(missing.stderr, null);
    } finally {
      process.chdir(previous);
    }
  }));

test('git status does not execute the configured filesystem monitor', () =>
  withTempTree('git-exec-fsmonitor-', (repo) => {
    prepareRepo(repo);
    configureMarker(repo, 'core.fsmonitor');
    const marker = path.join(repo, markerName);
    assert.match(stdout(git(repo, ['status', '--porcelain'])), / M tracked\.txt|^M tracked\.txt/m);
    assert.equal(fs.existsSync(marker), false);
    fixtureGit(repo, ['status', '--porcelain']);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'ran');
  }));

test('git diff uses its built-in diff instead of the configured external diff', () =>
  withTempTree('git-exec-diff-', (repo) => {
    prepareRepo(repo);
    configureMarker(repo, 'diff.external');
    const marker = path.join(repo, markerName);
    assert.match(stdout(git(repo, ['diff'])), /^\+modified$/m);
    assert.match(stdout(git(repo, ['-c', 'core.quotepath=false', 'diff', '--stat'])), /tracked\.txt/);
    assert.equal(fs.existsSync(marker), false);
    fixtureGit(repo, ['diff']);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'ran');
  }));

test('git ignores the repository pager and leaves no execution marker', () =>
  withTempTree('git-exec-pager-', (repo) => {
    prepareRepo(repo);
    const pager = configureMarker(repo, 'core.pager');
    const env = gitEnv();
    delete env.GIT_PAGER;
    // git var reports the pager Git would select with a terminal attached.
    assert.equal(fixtureGit(repo, ['var', 'GIT_PAGER'], env), pager);
    assert.equal(stdout(git(repo, ['var', 'GIT_PAGER'])), 'cat');
    assert.equal(stdout(git(repo, ['--paginate', 'log', '-1', '--format=%s'])), 'Initialize fixture');
    assert.equal(fs.existsSync(path.join(repo, markerName)), false);
  }));

test('git ignores inherited and caller Git redirects and keeps caller non-Git settings', () =>
  withTempTree('git-exec-redirect-', (tree) => {
    const target = fs.realpathSync(tree);
    const other = path.join(target, 'other');
    const home = path.join(target, 'home');
    fs.mkdirSync(other);
    fs.mkdirSync(home);
    for (const repo of [target, other]) stdout(runGit(repo, ['init', '--quiet']));
    fs.writeFileSync(path.join(home, '.gitconfig'), '[test]\n\tgitExecFixture = from-home\n', 'utf8');
    const previous = process.env.GIT_DIR;
    try {
      process.env.GIT_DIR = path.join(other, '.git');
      const root = stdout(git(target, ['rev-parse', '--show-toplevel']));
      assert.equal(path.resolve(root), target);
      assert.equal(stdout(git(target, ['config', '--global', '--get', 'test.gitExecFixture'], {
        HOME: home,
        GIT_CONFIG_GLOBAL: path.join(other, 'absent'),
      })), 'from-home');
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  }));

test('runGit forwards caller input and maxBuffer', () =>
  withTempTree('git-exec-input-', (repo) => {
    stdout(runGit(repo, ['init', '--quiet']));
    const input = 'Plan_85 D25\n';
    fs.writeFileSync(path.join(repo, 'input.txt'), input, 'utf8');
    const args = ['hash-object', '--stdin'];
    const expected = stdout(runGit(repo, ['hash-object', 'input.txt']));
    assert.equal(stdout(runGit(repo, args, { input, maxBuffer: 1024 })), expected);
    assert.equal(runGit(repo, args, { input, maxBuffer: 1 }).error?.code, 'ENOBUFS');
  }));
