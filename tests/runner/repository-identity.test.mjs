/** Guards OW-098 D17 repository capture and artifact publication with real Git fixtures. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { git } from '../../src/home/lib/runner/git-state.mjs';
import {
  captureRepositoryIdentity, IDENTITY_REASON, publishRepositoryIdentity,
  REPOSITORY_IDENTITY_FILE, REPOSITORY_IDENTITY_VERSION,
} from '../../src/home/lib/runner/repository-identity.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

function fixture(t) {
  const root = makeTempTree('repository-identity-');
  t.after(() => removeTempTree(root));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  env.GIT_CONFIG_GLOBAL = path.join(root, 'absent-config');
  env.GIT_CONFIG_NOSYSTEM = '1';

  function run(repo, ...args) {
    const result = git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], env);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout.trim();
  }

  function init(name = 'repo', format = 'sha1') {
    const repo = path.join(root, name);
    fs.mkdirSync(repo);
    run(repo, 'init', '--quiet', '--initial-branch=main', `--object-format=${format}`);
    return repo;
  }

  function commit(repo, message = 'fixture') {
    run(repo, 'commit', '--quiet', '--allow-empty', '-m', message);
    return run(repo, 'rev-parse', 'HEAD');
  }

  return { root, env, run, init, commit, capture: (repo) => captureRepositoryIdentity(repo, { baseEnv: env }) };
}

function record(gitCommonDir, rootCommits, reason = null) {
  return { version: 1, gitCommonDir, rootCommits, reason };
}

function commonDir(repo) {
  return fs.realpathSync(path.join(repo, '.git'));
}

function mockGit(t, implementation) {
  t.mock.method(childProcess, 'spawnSync', implementation);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test('captures one root from a repository with more than one commit', (t) => {
  const { init, commit, capture } = fixture(t);
  const repo = init();
  const root = commit(repo, 'root');
  commit(repo, 'tip');
  const identity = capture(repo);
  assert.deepEqual(identity, record(commonDir(repo), [root]));
  assert.ok(Object.isFrozen(identity));
  assert.ok(Object.isFrozen(identity.rootCommits));
});

test('a linked worktree shares its main repository common directory and roots', (t) => {
  const { root, init, commit, run, capture } = fixture(t);
  const repo = init();
  const first = commit(repo);
  const linked = path.join(root, 'linked worktree');
  run(repo, 'worktree', 'add', '--quiet', '-b', 'linked', linked);
  assert.deepEqual(capture(repo), record(commonDir(repo), [first]));
  assert.deepEqual(capture(linked), capture(repo));
});

test('captures sorted roots across unrelated branches', (t) => {
  const { init, commit, run, capture } = fixture(t);
  const repo = init();
  const first = commit(repo, 'first root');
  run(repo, 'checkout', '--quiet', '--orphan', 'unrelated');
  const second = commit(repo, 'second root');
  assert.deepEqual(capture(repo), record(commonDir(repo), [first, second].sort()));
});

test('adding a Git note leaves the root list unchanged', (t) => {
  const { init, commit, run, capture } = fixture(t);
  const repo = init();
  const root = commit(repo);
  const before = capture(repo);
  assert.deepEqual(before, record(commonDir(repo), [root]));
  run(repo, 'notes', 'add', '-m', 'n', 'HEAD');
  assert.deepEqual(capture(repo), before);
});

test('an unrelated root is included through a branch or remote-tracking ref', (t) => {
  const { init, commit, run, capture } = fixture(t);
  const repo = init();
  const first = commit(repo);
  const unrelated = run(repo, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated root');
  run(repo, 'update-ref', 'refs/custom/other', unrelated);
  assert.deepEqual(capture(repo), record(commonDir(repo), [first]));

  const both = record(commonDir(repo), [first, unrelated].sort());
  run(repo, 'update-ref', 'refs/remotes/origin/other', unrelated);
  assert.deepEqual(capture(repo), both);
  run(repo, 'update-ref', '-d', 'refs/remotes/origin/other');
  run(repo, 'update-ref', 'refs/heads/other', unrelated);
  assert.deepEqual(capture(repo), both);
});

test('a replacement that makes the tip parentless leaves the root list unchanged', (t) => {
  const { env, init, commit, run, capture } = fixture(t);
  const repo = init();
  const root = commit(repo, 'root');
  const tip = commit(repo, 'tip');
  const before = capture(repo);
  assert.deepEqual(before, record(commonDir(repo), [root]));
  run(repo, 'replace', '--graft', tip);
  assert.equal(run(repo, 'rev-list', '--max-parents=0', 'HEAD'), tip);
  assert.deepEqual(capture(repo), before);
  assert.deepEqual(captureRepositoryIdentity(repo, { baseEnv: { ...env, GIT_NO_REPLACE_OBJECTS: '' } }), before);
});

test('includes a root reachable only from detached HEAD', (t) => {
  const { init, commit, run, capture } = fixture(t);
  const repo = init();
  run(repo, 'checkout', '--quiet', '--orphan', 'temporary');
  const detached = commit(repo);
  run(repo, 'checkout', '--quiet', '--detach', detached);
  run(repo, 'branch', '-D', 'temporary');
  assert.equal(run(repo, 'for-each-ref'), '');
  assert.deepEqual(capture(repo), record(commonDir(repo), [detached]));
});

test('unborn HEAD still captures roots from other branches, including a ref with the same prefix', (t) => {
  const { init, commit, run, capture } = fixture(t);
  const repo = init();
  const first = commit(repo);
  run(repo, 'branch', '-m', 'main/committed');
  run(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  assert.deepEqual(capture(repo), record(commonDir(repo), [first]));
});

test('a truly empty repository has a frozen empty root list', (t) => {
  const { init, capture } = fixture(t);
  const repo = init();
  const identity = capture(repo);
  assert.deepEqual(identity, record(commonDir(repo), []));
  assert.ok(Object.isFrozen(identity.rootCommits));
});

test('peels nested annotated tags and skips non-commit objects', (t) => {
  const { init, commit, run, capture } = fixture(t);
  const repo = init();
  const main = commit(repo, 'main root');
  run(repo, 'checkout', '--quiet', '--orphan', 'tagged');
  const tagged = commit(repo, 'tagged root');
  run(repo, 'tag', '-a', 'inner', '-m', 'inner', tagged);
  run(repo, 'tag', '-a', 'outer', '-m', 'outer', 'refs/tags/inner');
  run(repo, 'tag', '-d', 'inner');
  run(repo, 'tag', 'tree', 'HEAD^{tree}');
  run(repo, 'tag', '-a', 'annotated-tree', '-m', 'tree', 'HEAD^{tree}');
  run(repo, 'checkout', '--quiet', 'main');
  run(repo, 'branch', '-D', 'tagged');
  assert.deepEqual(capture(repo), record(commonDir(repo), [main, tagged].sort()));
});

test('accepts full SHA-256 root IDs', (t) => {
  const { init, commit, capture } = fixture(t);
  const repo = init('sha256', 'sha256');
  const root = commit(repo);
  assert.match(root, /^[0-9a-f]{64}$/);
  assert.deepEqual(capture(repo), record(commonDir(repo), [root]));
});

test('a depth-one clone reports shallow history with its own common directory', (t) => {
  const { root, init, commit, run, capture } = fixture(t);
  const repo = init();
  commit(repo, 'root');
  commit(repo, 'tip');
  const shallow = path.join(root, 'shallow');
  run(root, 'clone', '--quiet', '--depth', '1', pathToFileURL(repo).href, shallow);
  assert.deepEqual(capture(shallow), record(commonDir(shallow), null, IDENTITY_REASON.SHALLOW_HISTORY));
});

test('honors a discovery ceiling when probing a plain directory', (t) => {
  const { root, env } = fixture(t);
  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);
  const identity = captureRepositoryIdentity(plain, { baseEnv: { ...env, GIT_CEILING_DIRECTORIES: root } });
  assert.deepEqual(identity, record(null, null, IDENTITY_REASON.NOT_A_REPOSITORY));
  assert.ok(Object.isFrozen(identity));
});

test('an empty PATH reports unavailable Git', (t) => {
  const { env, init } = fixture(t);
  const repo = init();
  const baseEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  baseEnv.PATH = '';
  assert.deepEqual(captureRepositoryIdentity(repo, { baseEnv }), record(null, null, IDENTITY_REASON.GIT_UNAVAILABLE));
});

test('a ref pointing at a missing object is a probe failure even when HEAD resolves', (t) => {
  const { init, commit, capture } = fixture(t);
  const repo = init();
  commit(repo);
  fs.writeFileSync(path.join(commonDir(repo), 'refs', 'heads', 'broken'), `${'1'.repeat(40)}\n`, 'utf8');
  assert.deepEqual(capture(repo), record(commonDir(repo), null, IDENTITY_REASON.PROBE_FAILED));
});

test('a tag whose target is missing fails peeling', (t) => {
  const { root, init, commit, run, capture } = fixture(t);
  const repo = init();
  commit(repo);
  const tagFile = path.join(root, 'tag-object');
  fs.writeFileSync(tagFile, `object ${'1'.repeat(40)}\ntype commit\ntag broken\n\nBroken target\n`, 'utf8');
  const tag = run(repo, 'hash-object', '-t', 'tag', '--literally', '-w', tagFile);
  run(repo, 'update-ref', 'refs/tags/broken', tag);
  assert.equal(run(repo, 'cat-file', '-t', 'refs/tags/broken'), 'tag');
  assert.deepEqual(capture(repo), record(commonDir(repo), null, IDENTITY_REASON.PROBE_FAILED));
});

test('a dangling symbolic HEAD target is a broken ref rather than an unborn branch', (t) => {
  const { init, run, capture } = fixture(t);
  const repo = init();
  run(repo, 'symbolic-ref', 'refs/heads/main', 'refs/heads/missing');
  assert.deepEqual(capture(repo), record(commonDir(repo), null, IDENTITY_REASON.PROBE_FAILED));
});

test('inherited repository and object redirects cannot alter the answer', (t) => {
  const { env, init, commit } = fixture(t);
  const repo = init();
  const root = commit(repo, 'selected');
  const other = init('other');
  commit(other, 'other');
  const gitDirKey = process.platform === 'win32' ? 'git_dir' : 'GIT_DIR';
  const baseEnv = Object.freeze({
    ...env,
    [gitDirKey]: commonDir(other),
    GIT_WORK_TREE: other,
    GIT_COMMON_DIR: commonDir(other),
    GIT_INDEX_FILE: path.join(commonDir(other), 'index'),
    GIT_OBJECT_DIRECTORY: path.join(commonDir(other), 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(commonDir(other), 'objects'),
    GIT_NAMESPACE: 'other',
  });
  assert.deepEqual(captureRepositoryIdentity(repo, { baseEnv }), record(commonDir(repo), [root]));
});

test('an initialized submodule has its own identity within a superproject', (t) => {
  const { init, commit, run, capture } = fixture(t);
  const source = init('source');
  const submoduleRoot = commit(source, 'submodule root');
  const repo = init();
  const superprojectRoot = commit(repo, 'superproject root');
  run(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', source, 'nested');
  const submodule = path.join(repo, 'nested');
  assert.equal(fs.realpathSync(run(submodule, 'rev-parse', '--show-superproject-working-tree')), fs.realpathSync(repo));
  assert.deepEqual(capture(repo), record(commonDir(repo), [superprojectRoot]));
  assert.deepEqual(capture(submodule), record(fs.realpathSync(path.join(commonDir(repo), 'modules', 'nested')), [submoduleRoot]));
});

test('probing a directory inside an unrelated worktree fails root verification', (t) => {
  const { init, commit, capture } = fixture(t);
  const repo = init();
  commit(repo);
  const nested = path.join(repo, 'nested');
  fs.mkdirSync(nested);
  assert.deepEqual(capture(nested), record(commonDir(repo), null, IDENTITY_REASON.PROBE_FAILED));
});

test('invalid input returns a failure record', () => {
  assert.deepEqual(captureRepositoryIdentity(''), record(null, null, IDENTITY_REASON.PROBE_FAILED));
});

test('Git timeouts and unrecognized path-format options are probe failures', (t) => {
  const { init, capture } = fixture(t);
  const repo = init();
  const replies = [
    { error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), stdout: '', stderr: '', status: null, signal: 'SIGTERM' },
    { stdout: '--path-format=absolute\n.git\n', stderr: '', status: 0, signal: null },
  ];
  mockGit(t, (_command, _args, options) => {
    assert.equal(options.timeout, 20_000);
    assert.equal(options.env.LC_ALL, 'C');
    return replies.shift();
  });
  assert.deepEqual(capture(repo), record(null, null, IDENTITY_REASON.PROBE_FAILED));
  assert.deepEqual(capture(repo), record(null, null, IDENTITY_REASON.PROBE_FAILED));
  assert.equal(replies.length, 0);
});

test('ref changes observed after the root walk invalidate the capture', (t) => {
  const { init, commit, run, capture } = fixture(t);
  const repo = init();
  const root = commit(repo);
  const spawnSync = childProcess.spawnSync;
  let walked;
  mockGit(t, (command, args, options) => {
    const result = spawnSync(command, args, options);
    if (args.includes('rev-list')) {
      walked = options.input;
      run(repo, 'branch', 'new-ref');
    }
    return result;
  });
  assert.deepEqual(capture(repo), record(commonDir(repo), null, IDENTITY_REASON.PROBE_FAILED));
  assert.equal(walked, `${root}\n`);
  assert.equal(run(repo, 'rev-parse', 'refs/heads/new-ref'), root);
});

test('publishes the frozen record exactly and propagates publication errors', (t) => {
  const { root, init, commit, capture } = fixture(t);
  const repo = init();
  commit(repo);
  const identity = capture(repo);
  const runDir = path.join(root, 'run');
  assert.equal(REPOSITORY_IDENTITY_VERSION, 1);
  assert.equal(REPOSITORY_IDENTITY_FILE, 'repository-identity.json');
  assert.ok(Object.isFrozen(IDENTITY_REASON));
  assert.ok(Object.isFrozen(identity));
  publishRepositoryIdentity(runDir, identity);
  const file = path.join(runDir, REPOSITORY_IDENTITY_FILE);
  assert.deepEqual(fs.readdirSync(runDir), [REPOSITORY_IDENTITY_FILE]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), identity);
  assert.throws(() => publishRepositoryIdentity(file, identity), { code: 'EEXIST' });
});
