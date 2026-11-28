import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { decodeSnapshot, compareSnapshots } from '../../src/home/lib/meta/snapshot-format.mjs';
import { writeBuildBefore, writeBuildAfter } from '../../src/home/lib/runner/build-evidence.mjs';
import { worktreeSnapshot } from '../../src/home/lib/runner/git-state.mjs';
import { resolveIgnoredScope } from '../../src/home/lib/runner/scope-ignored.mjs';

function folder(t) {
  const root = makeTempTree('scope-ignored-snapshot-');
  t.after(() => removeTempTree(root));
  return root;
}

function git(root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
}

function repository(t) {
  const root = folder(t);
  git(root, 'init');
  return root;
}

function commitBaseline(root) {
  git(root, '-c', 'user.name=Snapshot Test', '-c', 'user.email=snapshot@example.invalid', 'commit', '-m', 'Fixture baseline');
}

function write(root, name, text) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function read(root, name) {
  return fs.readFileSync(path.join(root, name), 'utf8');
}

function snapshotRows(text) {
  const snapshot = decodeSnapshot(text);
  assert.equal(snapshot.ok, true, snapshot.detail);
  return snapshot.rows;
}

function contentState(bytes) {
  return `U\t${bytes.length}:${createHash('sha256').update(bytes).digest('hex')}`;
}

test('a tracked sibling, same-size rewrite and deletion use the existing snapshot comparison', (t) => {
  const root = repository(t);
  const tracked = 'build/tracked.txt';
  const edited = 'build/edited.txt';
  const deleted = 'build/deleted.txt';
  const unnamed = 'build/unnamed.log';
  write(root, tracked, 'base\n');
  write(root, '.gitignore', 'build/*.txt\nbuild/*.log\n');
  git(root, 'add', '--', '.gitignore');
  git(root, 'add', '-f', '--', tracked);
  commitBaseline(root);
  write(root, tracked, 'dirty\n');
  write(root, edited, 'abc');
  write(root, deleted, 'remove');
  write(root, unnamed, 'outside the pattern');

  const ignored = resolveIgnoredScope(root, ['build/*.txt']);
  assert.deepEqual(ignored, [deleted, edited]);
  const before = worktreeSnapshot(root, ignored);
  const beforeRows = snapshotRows(before);
  assert.equal(beforeRows.get(tracked), '1\t1');
  assert.equal(beforeRows.get(edited), contentState(Buffer.from('abc')));
  assert.equal(beforeRows.get(deleted), contentState(Buffer.from('remove')));
  assert.equal(beforeRows.has(unnamed), false);
  assert.equal(snapshotRows(worktreeSnapshot(root)).has(edited), false);

  write(root, edited, 'xyz');
  fs.unlinkSync(path.join(root, deleted));
  write(root, unnamed, 'changed outside the pattern');
  const after = worktreeSnapshot(root, ignored);
  const afterRows = snapshotRows(after);
  assert.equal(afterRows.get(edited), contentState(Buffer.from('xyz')));
  assert.equal(afterRows.get(deleted), 'U\tmissing');
  assert.equal(afterRows.has(unnamed), false);
  assert.deepEqual(compareSnapshots(before, after), { ok: true, changed: [deleted, edited] });
});

test('an ignored link to a directory outside the repository hashes the link text', (t) => {
  const root = repository(t);
  const target = folder(t);
  const name = 'build/linked.txt';
  const link = path.join(root, name);
  write(root, '.gitignore', 'build/*.txt\n');
  fs.mkdirSync(path.dirname(link));
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');

  const ignored = resolveIgnoredScope(root, ['build/*.txt']);
  assert.deepEqual(ignored, [name]);
  const before = worktreeSnapshot(root, ignored);
  assert.equal(snapshotRows(before).get(name), contentState(fs.readlinkSync(link, { encoding: 'buffer' })));
  write(target, 'outside.txt', 'target changed');
  assert.equal(worktreeSnapshot(root, ignored), before);
});

test('build evidence replays the before list even when Git classification changes', (t) => {
  const repoRoot = repository(t);
  const runDir = folder(t);
  const existing = 'build/existing.txt';
  const late = 'build/late.txt';
  const newline = 'build/two\nlines.txt';
  const options = { runDir, repoRoot, isGitRepo: true };
  write(repoRoot, '.gitignore', 'build/\n');
  git(repoRoot, 'add', '--', '.gitignore');
  commitBaseline(repoRoot);
  write(repoRoot, existing, 'old');
  if (process.platform !== 'win32') write(repoRoot, newline, 'same');

  writeBuildBefore({ ...options, scopePatterns: ['build/*.txt'] });
  const list = `${existing}\n` + (process.platform === 'win32' ? '' : `${JSON.stringify(newline)}\n`);
  assert.equal(read(runDir, 'scope-ignored.txt'), list);
  const before = snapshotRows(read(runDir, 'state-before.txt'));
  assert.equal(before.get(existing), contentState(Buffer.from('old')));
  assert.equal(before.has(late), false);

  write(repoRoot, existing, 'new');
  git(repoRoot, 'add', '-f', '--', existing);
  write(repoRoot, late, 'created after the baseline');
  writeBuildAfter(options);
  assert.equal(read(runDir, 'scope-ignored.txt'), list);
  const after = snapshotRows(read(runDir, 'state-after.txt'));
  assert.equal(snapshotRows(worktreeSnapshot(repoRoot)).get(existing), '1\t0');
  assert.equal(after.get(existing), contentState(Buffer.from('new')));
  assert.equal(after.has(late), false);
  if (process.platform !== 'win32') {
    assert.equal(before.get(newline), contentState(Buffer.from('same')));
    assert.equal(after.get(newline), before.get(newline));
  }
});

test('build evidence writes an empty ignored list when no paths match', (t) => {
  const repoRoot = repository(t);
  const runDir = folder(t);
  const options = { runDir, repoRoot, isGitRepo: true };
  write(repoRoot, '.gitignore', 'build/\n');
  write(repoRoot, 'build/unnamed.txt', 'outside the pattern');

  writeBuildBefore({ ...options, scopePatterns: ['other/*.txt'] });
  writeBuildAfter(options);
  assert.equal(read(runDir, 'scope-ignored.txt'), '');
  const ordinary = worktreeSnapshot(repoRoot);
  assert.equal(read(runDir, 'state-before.txt'), ordinary);
  assert.equal(read(runDir, 'state-after.txt'), ordinary);
});
