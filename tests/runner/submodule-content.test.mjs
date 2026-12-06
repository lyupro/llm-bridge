import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { withTempTree } from '../temp-tree.mjs';
import { gitEnv, gitExecutable } from '../../src/home/lib/runner/git-exec.mjs';
import { worktreeSnapshot } from '../../src/home/lib/runner/git-state.mjs';
import { compareSnapshots, decodeSnapshot } from '../../src/home/lib/meta/snapshot-format.mjs';

const childPath = 'modules/child';
const tracked = 'tracked-и.txt';
const write = (repo, file, contents) => fs.writeFileSync(path.join(repo, file), contents, 'utf8');

function spawnFixtureGit(repo, args) {
  const executable = gitExecutable();
  assert.ok(executable, 'Git is required for submodule fixtures');
  return spawnSync(executable, ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, env: gitEnv() });
}

function fixtureGit(repo, ...args) {
  const result = spawnFixtureGit(repo, args);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function commit(repo) {
  fixtureGit(repo, '-c', 'user.name=Snapshot test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Record fixture');
}

function init(repo) {
  fs.mkdirSync(repo);
  fixtureGit(repo, 'init', '--quiet');
}

function sourceRepo(repo) {
  init(repo);
  write(repo, tracked, 'baseline\n');
  write(repo, '.gitattributes', '* -text\ntracked-* filter=child-marker\n');
  write(repo, '.gitignore', 'ignored.tmp\n');
  fixtureGit(repo, 'add', '--', tracked, '.gitattributes', '.gitignore');
  commit(repo);
}

function addSubmodule(repo, source, relative) {
  fixtureGit(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', '--', source, relative);
  commit(repo);
}

function fixture(tree, { nested = false } = {}) {
  const source = path.join(tree, 'source');
  const parent = path.join(tree, 'parent');
  sourceRepo(source);
  if (nested) {
    const grandchildSource = path.join(tree, 'grandchild-source');
    sourceRepo(grandchildSource);
    addSubmodule(source, grandchildSource, 'nested/grandchild');
  }
  init(parent);
  addSubmodule(parent, source, childPath);
  const child = path.join(parent, childPath);
  if (nested) {
    fixtureGit(parent, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive', '--quiet');
  }
  return { parent, child };
}

function rows(snapshot) {
  const decoded = decodeSnapshot(snapshot);
  assert.equal(decoded.ok, true, decoded.detail);
  return decoded.rows;
}

function contentState(content) {
  return `U\t${Buffer.byteLength(content)}:${createHash('sha256').update(content).digest('hex')}`;
}

test('snapshot changes name only the same-size tracked edit and the new child file at a fixed HEAD', () =>
  withTempTree('submodule-edits-', (tree) => {
    const { parent, child } = fixture(tree);
    const head = fixtureGit(child, 'rev-parse', 'HEAD');
    const added = ' new-я.txt';
    write(child, tracked, 'original\n');
    const before = worktreeSnapshot(parent);
    assert.equal(rows(before).get(`${childPath}/${tracked}`), contentState('original\n'));

    write(child, tracked, 'modified\n');
    write(child, added, 'new child file\n');
    write(child, 'ignored.tmp', 'outside the child listing\n');
    const after = worktreeSnapshot(parent);

    assert.equal(fs.statSync(path.join(child, tracked)).size, Buffer.byteLength('original\n'));
    assert.equal(fixtureGit(child, 'rev-parse', 'HEAD'), head);
    assert.deepEqual(compareSnapshots(before, after), {
      ok: true, changed: [`${childPath}/${added}`, `${childPath}/${tracked}`],
    });
    assert.equal(rows(after).get(`${childPath}/${tracked}`), contentState('modified\n'));
    assert.equal(rows(after).get(`${childPath}/${added}`), contentState('new child file\n'));
  }));

for (const filter of ['clean', 'process']) {
  test(`two snapshots leave the calibrated child ${filter} filter counter at zero`, () =>
    withTempTree(`submodule-filter-${filter}-`, (tree) => {
      const { parent, child } = fixture(tree);
      const counter = path.join(tree, 'counter');
      const script = path.join(tree, 'count-filter.cjs');
      const quote = (value) => `'${value.replaceAll(path.sep, '/').replaceAll("'", "'\\''")}'`;
      // D27: startup is the witness for a process filter, even when it exits before the handshake.
      write(tree, 'count-filter.cjs', `require('node:fs').appendFileSync(${JSON.stringify(counter)}, '1', 'utf8');\n`
        + (filter === 'clean' ? 'process.stdin.pipe(process.stdout);\n' : ''));
      fixtureGit(child, 'config', '--local', `filter.child-marker.${filter}`,
        `${quote(process.execPath)} ${quote(script)}`);
      fixtureGit(child, 'config', '--local', 'filter.child-marker.required', 'true');
      const blob = fixtureGit(child, 'rev-parse', `HEAD:${tracked}`);
      fixtureGit(child, 'update-index', '--cacheinfo', `100644,${blob},${tracked}`);
      const changed = 'a longer uncommitted child edit\n';
      write(child, tracked, changed);
      write(tree, 'counter', '');
      const witness = spawnFixtureGit(child, ['status', '--porcelain']);
      assert.ifError(witness.error);
      assert.ok(fs.statSync(counter).size > 0, witness.stderr);
      write(tree, 'counter', '');

      for (let call = 0; call < 2; call += 1) {
        assert.equal(rows(worktreeSnapshot(parent)).get(`${childPath}/${tracked}`), contentState(changed));
        assert.equal(fs.statSync(counter).size, 0);
      }
    }));
}

test('nested gitlinks are expanded to full superproject-relative paths', () =>
  withTempTree('submodule-nested-', (tree) => {
    const { parent, child } = fixture(tree, { nested: true });
    const before = worktreeSnapshot(parent);
    write(path.join(child, 'nested', 'grandchild'), tracked, 'modified\n');
    assert.deepEqual(compareSnapshots(before, worktreeSnapshot(parent)), {
      ok: true, changed: [`${childPath}/nested/grandchild/${tracked}`],
    });
  }));

test('an uninitialized gitlink is absent and a broken child listing yields one unreadable row', () =>
  withTempTree('submodule-unavailable-', (tree) => {
    const { parent, child } = fixture(tree);
    fixtureGit(parent, 'submodule', 'deinit', '--force', '--', childPath);
    assert.deepEqual([...rows(worktreeSnapshot(parent))], []);

    write(child, '.git', 'gitdir: missing-git-directory\n');
    assert.deepEqual([...rows(worktreeSnapshot(parent))], [[childPath, 'U\tunreadable']]);
  }));

test('an invalid .git directory cannot yield a successful empty listing from the parent', () =>
  withTempTree('submodule-invalid-directory-', (tree) => {
    const { parent, child } = fixture(tree);
    fixtureGit(parent, 'submodule', 'deinit', '--force', '--', childPath);
    fs.mkdirSync(path.join(child, '.git'));
    assert.deepEqual([...rows(worktreeSnapshot(parent))], [[childPath, 'U\tunreadable']]);
  }));

test('an unreadable child has one row even when the parent reports a changed gitlink', () =>
  withTempTree('submodule-unreadable-index-', (tree) => {
    const { parent, child } = fixture(tree);
    write(child, tracked, 'new child revision\n');
    fixtureGit(child, 'add', '--', tracked);
    commit(child);
    assert.equal(rows(worktreeSnapshot(parent)).get(childPath), '1\t1');

    const index = path.resolve(child, fixtureGit(child, 'rev-parse', '--git-path', 'index'));
    fs.writeFileSync(index, 'invalid child index\n', 'utf8');
    assert.deepEqual([...rows(worktreeSnapshot(parent))], [[childPath, 'U\tunreadable']]);
  }));

test('unchanged child content yields byte-identical snapshots without Git administration paths', () =>
  withTempTree('submodule-stable-', (tree) => {
    const { parent } = fixture(tree);
    const before = worktreeSnapshot(parent);
    assert.deepEqual([...rows(before).keys()], ['.gitattributes', '.gitignore', tracked]
      .map((file) => `${childPath}/${file}`));
    assert.equal(worktreeSnapshot(parent), before);
  }));

test('a child directory link is recorded as a link and cannot redirect a tracked path into .git', () =>
  withTempTree('submodule-link-', (tree) => {
    const parent = path.join(tree, 'parent');
    const child = path.join(parent, 'child');
    init(parent);
    init(child);
    const directory = path.join(child, 'directory');
    const admin = path.join(child, '.git');
    const linked = path.join(child, 'linked');
    fs.mkdirSync(directory);
    write(directory, 'content.txt', 'tracked content\n');
    write(child, 'linked', 'tracked file before replacement\n');
    fixtureGit(child, 'add', '--', 'directory/content.txt', 'linked');
    commit(child);
    fixtureGit(parent, 'add', '--', 'child');
    commit(parent);

    fs.renameSync(path.join(directory, 'content.txt'), path.join(admin, 'content.txt'));
    fs.renameSync(directory, path.join(tree, 'original-directory'));
    fs.renameSync(linked, path.join(tree, 'original-file'));
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(admin, directory, linkType);
    fs.symlinkSync(admin, linked, linkType);
    const before = worktreeSnapshot(parent);
    assert.equal(rows(before).get('child/linked'), contentState(fs.readlinkSync(linked, { encoding: 'buffer' })));
    assert.equal(rows(before).get('child/directory/content.txt'), 'U\tunreadable');
    write(admin, 'content.txt', 'changed metadata file\n');
    assert.equal(worktreeSnapshot(parent), before);
  }));

test('child rows respect the run-folder prefix and leave frozen paths to the scoped snapshot', (t) =>
  withTempTree('submodule-exclusions-', (tree) => {
    const { parent, child } = fixture(tree);
    const runs = path.join(child, 'runs');
    const previousRuns = process.env.LLM_BRIDGE_RUNS_ROOT;
    t.after(() => {
      if (previousRuns === undefined) delete process.env.LLM_BRIDGE_RUNS_ROOT;
      else process.env.LLM_BRIDGE_RUNS_ROOT = previousRuns;
    });
    process.env.LLM_BRIDGE_RUNS_ROOT = runs;
    fs.mkdirSync(runs);
    write(runs, 'artifact.txt', 'run output\n');
    write(child, 'runs-peer.txt', 'worktree content\n');
    write(child, 'ignored.tmp', 'frozen content\n');

    const snapshot = rows(worktreeSnapshot(parent, [`${childPath}/${tracked}`, `${childPath}/ignored.tmp`]));
    assert.equal(snapshot.has(`${childPath}/runs/artifact.txt`), false);
    assert.equal(snapshot.get(`${childPath}/runs-peer.txt`), contentState('worktree content\n'));
    assert.equal(snapshot.get(`${childPath}/${tracked}`), contentState('baseline\n'));
    assert.equal(snapshot.get(`${childPath}/ignored.tmp`), contentState('frozen content\n'));
  }));
