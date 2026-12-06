import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { withTempTree } from '../temp-tree.mjs';
import { changedPaths } from '../../src/home/lib/meta/paths.mjs';
import { outOfScope } from '../../src/home/lib/meta/verdict.mjs';
import { gitEnv, gitExecutable } from '../../src/home/lib/runner/git-exec.mjs';
import { worktreeSnapshot } from '../../src/home/lib/runner/git-state.mjs';

const parentFile = 'parent.txt';
const childPath = 'modules/child';
const grandchildPath = 'nested/grandchild';
const trackedFile = 'tracked.txt';
const newFile = 'new.txt';
const write = (repo, file, contents) => fs.writeFileSync(path.join(repo, file), contents, 'utf8');

function fixtureGit(repo, ...args) {
  const executable = gitExecutable();
  assert.ok(executable, 'Git is required for submodule fixtures');
  const result = spawnSync(executable, ['-C', repo, ...args], {
    encoding: 'utf8', windowsHide: true, env: gitEnv(),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function commit(repo) {
  fixtureGit(repo, '-c', 'user.name=Scope test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Record fixture');
}

function trackedRepo(tree, name, file) {
  const repo = path.join(tree, name);
  fs.mkdirSync(repo);
  fixtureGit(repo, 'init', '--quiet');
  write(repo, file, 'baseline');
  fixtureGit(repo, 'add', '--', file);
  commit(repo);
  return repo;
}

function addSubmodule(repo, source, relative) {
  fixtureGit(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', '--', source, relative);
  commit(repo);
}

function fixture(tree, { nested = false } = {}) {
  const source = trackedRepo(tree, 'source', trackedFile);
  const parent = trackedRepo(tree, 'parent', parentFile);
  if (nested) {
    const grandchildSource = trackedRepo(tree, 'grandchild-source', trackedFile);
    addSubmodule(source, grandchildSource, grandchildPath);
  }
  addSubmodule(parent, source, childPath);
  if (nested) {
    fixtureGit(parent, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive', '--quiet');
  }
  return { parent, child: path.join(parent, childPath) };
}

function pathsAfterChildEdits(tree) {
  const { parent, child } = fixture(tree);
  const head = fixtureGit(child, 'rev-parse', 'HEAD');
  const size = fs.statSync(path.join(child, trackedFile)).size;
  const before = worktreeSnapshot(parent);

  // D27 requires the scope verdict to see child content changes at an unchanged gitlink.
  write(parent, parentFile, 'modified');
  write(child, trackedFile, 'modified');
  write(child, newFile, 'new child file');
  const after = worktreeSnapshot(parent);

  assert.equal(fixtureGit(child, 'rev-parse', 'HEAD'), head);
  assert.equal(fs.statSync(path.join(child, trackedFile)).size, size);
  const touched = changedPaths(before, after);
  assert.deepEqual(touched, [`${childPath}/${newFile}`, `${childPath}/${trackedFile}`, parentFile]);
  return touched;
}

test('parent-file scope reports exactly the same-size tracked edit and the new child file', () =>
  withTempTree('submodule-scope-child-', (tree) => {
    const touched = pathsAfterChildEdits(tree);
    assert.deepEqual(outOfScope(touched, [parentFile]), [
      `${childPath}/${newFile}`,
      `${childPath}/${trackedFile}`,
    ]);
  }));

test('submodule glob and parent-file scope allow all three edits', () =>
  withTempTree('submodule-scope-allowed-', (tree) => {
    const touched = pathsAfterChildEdits(tree);
    assert.deepEqual(outOfScope(touched, [parentFile, `${childPath}/**`]), []);
  }));

test('parent-file scope reports a nested edit at its full superproject-relative path', () =>
  withTempTree('submodule-scope-nested-', (tree) => {
    const { parent, child } = fixture(tree, { nested: true });
    const before = worktreeSnapshot(parent);
    write(path.join(child, grandchildPath), trackedFile, 'modified');
    const after = worktreeSnapshot(parent);

    assert.deepEqual(outOfScope(changedPaths(before, after), [parentFile]), [
      `${childPath}/${grandchildPath}/${trackedFile}`,
    ]);
  }));

test('parent-file scope reports no violations when only the parent file changes', () =>
  withTempTree('submodule-scope-parent-', (tree) => {
    const { parent } = fixture(tree);
    const before = worktreeSnapshot(parent);
    write(parent, parentFile, 'modified');
    const touched = changedPaths(before, worktreeSnapshot(parent));

    assert.deepEqual(touched, [parentFile]);
    assert.deepEqual(outOfScope(touched, [parentFile]), []);
  }));
