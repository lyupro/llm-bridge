import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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

function spawnFixtureGit(repo, args, env = gitEnv()) {
  const executable = gitExecutable();
  assert.ok(executable, 'Git is required for the marker witness');
  return spawnSync(executable, ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, env });
}

function fixtureGit(repo, args, env) {
  return stdout(spawnFixtureGit(repo, args, env));
}

function commitFixture(repo, message) {
  fixtureGit(repo, ['-c', 'user.name=Git policy test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message]);
}

function prepareSubmodule(tree, attributesFile) {
  const source = path.join(tree, 'source');
  const parent = path.join(tree, 'parent');
  fs.mkdirSync(source);
  fs.mkdirSync(parent);
  prepareRepo(source);
  if (attributesFile === '.gitattributes') {
    fs.writeFileSync(path.join(source, attributesFile), 'tracked.txt filter=child-marker\n', 'utf8');
    fixtureGit(source, ['add', '--', attributesFile]);
    commitFixture(source, 'Track child attributes');
  }
  const first = fixtureGit(source, ['rev-parse', 'HEAD']);
  fixtureGit(source, ['add', '--', 'tracked.txt']);
  commitFixture(source, 'Update child content');
  const second = fixtureGit(source, ['rev-parse', 'HEAD']);

  fixtureGit(parent, ['init', '--quiet']);
  fixtureGit(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', '--', source, 'child']);
  const child = path.join(parent, 'child');
  fixtureGit(child, ['checkout', '--quiet', '--detach', first]);
  fixtureGit(parent, ['add', '--', 'child']);
  commitFixture(parent, 'Record initial gitlink');
  return { parent, child, first, second };
}

function activateChildFilter(tree, child, filter, attributesFile) {
  if (attributesFile === 'info/attributes') {
    const attributes = path.resolve(child, fixtureGit(child, ['rev-parse', '--git-path', attributesFile]));
    fs.mkdirSync(path.dirname(attributes), { recursive: true });
    fs.writeFileSync(attributes, 'tracked.txt filter=child-marker\n', 'utf8');
  }
  const counter = path.join(tree, 'child-filter-counter');
  const script = path.join(tree, 'count-filter.cjs');
  const shellQuote = (value) => `'${value.replaceAll(path.sep, '/').replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(counter)}, '1', 'utf8');\n` +
    // The process witness records startup and exits without a handshake, as in the superproject test.
    (filter === 'clean' ? 'process.stdin.pipe(process.stdout);\n' : ''), 'utf8');
  fixtureGit(child, ['config', '--local', `filter.child-marker.${filter}`,
    `${shellQuote(process.execPath)} ${shellQuote(script)}`]);
  fixtureGit(child, ['config', '--local', 'filter.child-marker.required', 'true']);
  const blob = fixtureGit(child, ['rev-parse', 'HEAD:tracked.txt']);
  // Clear the cached stat without changing the indexed blob so a size mismatch still requires a read.
  fixtureGit(child, ['update-index', '--cacheinfo', `100644,${blob},tracked.txt`]);
  fs.writeFileSync(path.join(child, 'tracked.txt'), 'a longer uncommitted child edit\n', 'utf8');
  fs.writeFileSync(counter, '', 'utf8');
  const witness = spawnFixtureGit(child, ['status', '--porcelain']);
  assert.ifError(witness.error);
  assert.ok(fs.statSync(counter).size > 0, `plain child status must start the configured filter: ${witness.stderr}`);
  fs.writeFileSync(counter, '', 'utf8');
  return counter;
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

for (const filter of ['clean', 'process']) {
  test(`git status and diff leave the configured ${filter} filter unexecuted`, () =>
    withTempTree(`git-exec-filter-${filter}-`, (repo) => {
      prepareRepo(repo);
      fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=mark\n', 'utf8');
      configureMarker(repo, `filter.mark.${filter}`);
      stdout(runGit(repo, ['config', '--local', 'filter.mark.required', 'true']));
      stdout(runGit(repo, ['config', '--local', 'core.excludesFile', path.join(repo, 'fixture-excludes')]));
      const marker = path.join(repo, markerName);

      const status = runGit(repo, ['status', '--porcelain']);
      assert.ifError(status.error);
      assert.equal(status.status, 0, status.stderr);
      assert.match(status.stdout, /^ M tracked\.txt$/m);
      assert.equal(status.stderr, '');
      const diff = runGit(repo, ['diff', 'HEAD', '--numstat']);
      assert.equal(stdout(diff), '1\t1\ttracked.txt');
      assert.equal(diff.stderr, '');
      assert.equal(fs.existsSync(marker), false);

      for (const args of [['status', '--porcelain'], ['diff', 'HEAD', '--numstat']]) {
        fs.writeFileSync(marker, '', 'utf8');
        // The raw process witness writes the marker and then exits without a filter handshake.
        const witness = spawnFixtureGit(repo, args);
        assert.ifError(witness.error);
        assert.equal(fs.readFileSync(marker, 'utf8'), 'ran', args.join(' '));
      }
    }));
}

for (const filter of ['clean', 'process']) {
  for (const attributesFile of ['.gitattributes', 'info/attributes']) {
    test(`status and diff leave the child ${filter} filter from ${attributesFile} unexecuted`, () =>
      withTempTree(`git-exec-child-${filter}-`, (tree) => {
        const { parent, child } = prepareSubmodule(tree, attributesFile);
        const counter = activateChildFilter(tree, child, filter, attributesFile);
        for (const args of [['status', '--porcelain'], ['diff', '--numstat']]) {
          assert.equal(stdout(runGit(parent, args)), '');
          assert.equal(fs.statSync(counter).size, 0, args.join(' '));
        }
      }));
  }
}

test('status and diff report staged and unstaged gitlink moves and ignore dirty-only edits', () =>
  withTempTree('git-exec-gitlinks-', (tree) => {
    const { parent, child, second } = prepareSubmodule(tree, '.gitattributes');
    const status = () => stdout(runGit(parent, ['status', '--porcelain']));
    const numstat = (...args) => stdout(runGit(parent, ['diff', '--numstat', ...args]));
    fs.writeFileSync(path.join(child, 'tracked.txt'), 'dirty at the recorded HEAD\n', 'utf8');
    assert.equal(status(), '');
    assert.equal(numstat(), '');
    fixtureGit(child, ['restore', '--', 'tracked.txt']);
    fixtureGit(child, ['checkout', '--quiet', '--detach', second]);

    assert.equal(status(), 'M child');
    assert.equal(numstat(), '1\t1\tchild');
    assert.equal(numstat('child'), '1\t1\tchild');
    fixtureGit(parent, ['add', '--', 'child']);
    assert.equal(status(), 'M  child');
    assert.equal(numstat('--cached'), '1\t1\tchild');
    assert.equal(numstat(), '');
  }));

test('submodule policy wins over config and caller options while preserving pathspecs', () =>
  withTempTree('git-exec-submodule-conflicts-', (tree) => {
    const { parent, child, first, second } = prepareSubmodule(tree, '.gitattributes');
    fixtureGit(child, ['checkout', '--quiet', '--detach', second]);
    fixtureGit(parent, ['add', '--', 'child']);
    commitFixture(parent, 'Record new gitlink');
    fixtureGit(child, ['checkout', '--quiet', '--detach', first]);
    const counter = activateChildFilter(tree, child, 'clean', '.gitattributes');
    fixtureGit(parent, ['config', '--local', 'status.submoduleSummary', 'true']);
    fixtureGit(parent, ['config', '--local', 'diff.submodule', 'diff']);
    fs.writeFileSync(path.join(parent, '-v'), 'this is a pathspec\n', 'utf8');

    const checkedGit = (...args) => {
      const output = stdout(runGit(parent, ['-c', 'diff.submodule=diff', '-c', 'status.submoduleSummary=true', ...args]));
      assert.equal(fs.statSync(counter).size, 0, args.join(' '));
      return output;
    };
    assert.equal(checkedGit('status', '-sv', '--ignore-submodules=none', '--', '-v'), '?? -v');
    fixtureGit(parent, ['add', '--', '-v']);
    for (const verbosity of ['-v', '-vv', '--verbose', '--verb']) {
      const status = checkedGit('status', '--ignore-submodules=none', verbosity, '--', 'child', '-v');
      assert.match(status, /modified:\s+child/);
      assert.match(status, /new file:\s+-v/);
      assert.doesNotMatch(status, /Submodules changed|^diff --git |^@@/m);
    }
    const overrides = ['--ignore-submodules=none', '--submodule=diff'];
    assert.equal(checkedGit('diff', '--numstat', ...overrides, '--', 'child'), '1\t1\tchild');
    for (const args of [['show', '--format=', 'HEAD'], ['log', '-1', '-p', '--format=']]) {
      for (const options of [[], overrides]) {
        const patch = checkedGit(...args, ...options, '--', 'child');
        assert.match(patch, /^diff --git a\/child b\/child$/m);
        assert.ok(patch.includes(`-Subproject commit ${first}`));
        assert.ok(patch.includes(`+Subproject commit ${second}`));
        assert.doesNotMatch(patch, /tracked\.txt|^[+-](original|modified)$/m);
      }
    }
  }));

test('git diff, show and log leave the configured textconv unexecuted', () =>
  withTempTree('git-exec-textconv-', (repo) => {
    prepareRepo(repo);
    fs.writeFileSync(path.join(repo, '.gitattributes'), '* diff=mark\n', 'utf8');
    configureMarker(repo, 'diff.mark.textconv');
    const marker = path.join(repo, markerName);
    const commands = [
      { args: ['diff', 'HEAD'], line: 'modified' },
      { args: ['show', 'HEAD'], line: 'original' },
      { args: ['log', '-1', '-p'], line: 'original' },
    ];
    for (const { args, line } of commands) {
      assert.ok(stdout(runGit(repo, ['-c', 'core.quotepath=false', ...args])).includes(`+${line}`));
      assert.equal(fs.existsSync(marker), false, args.join(' '));
    }
    for (const { args } of commands) {
      fs.writeFileSync(marker, '', 'utf8');
      fixtureGit(repo, args);
      assert.equal(fs.readFileSync(marker, 'utf8'), 'ran', args.join(' '));
    }
  }));

test('runGit refuses a filter driver that cannot be expressed with -c', () =>
  withTempTree('git-exec-filter-name-', (repo) => {
    prepareRepo(repo);
    configureMarker(repo, 'filter.bad=name.clean');
    fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=bad=name\n', 'utf8');

    const result = runGit(repo, ['status', '--porcelain']);
    assert.equal(result.status, null);
    assert.equal(result.error?.code, 'EGITFILTER');
    assert.match(result.error.message, /bad=name/);
    assert.equal(fs.existsSync(path.join(repo, markerName)), false);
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
    const raw = runGit(repo, args, { encoding: 'buffer', input: Buffer.from(input), maxBuffer: 1024 });
    assert.ifError(raw.error);
    assert.equal(raw.status, 0);
    assert.deepEqual(raw.stdout, Buffer.from(`${expected}\n`));
    assert.ok(Buffer.isBuffer(raw.stderr));
    assert.equal(runGit(repo, args, { input, maxBuffer: 1 }).error?.code, 'ENOBUFS');
  }));

test('runGit passes the timeout and kill signal to both Git spawns', (t) => {
  const spawn = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: Buffer.alloc(0) }));
  syncBuiltinESMExports();
  try {
    assert.equal(runGit('test repo', ['status'], { timeout: 2_000 }).status, 0);
    assert.equal(spawn.mock.callCount(), 2);
    for (const { arguments: [, , options] } of spawn.mock.calls) {
      assert.ok(options.timeout > 0 && options.timeout <= 2_000);
      assert.equal(options.killSignal, 'SIGKILL');
    }
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});
