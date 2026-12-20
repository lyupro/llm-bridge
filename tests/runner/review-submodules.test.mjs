import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { withTempTree } from '../temp-tree.mjs';
import { gitEnv, gitExecutable } from '../../src/home/lib/runner/git-exec.mjs';
import { reviewScope } from '../../src/home/lib/runner/git-state.mjs';
import { INSTRUCTIONS } from '../../src/home/lib/runner/prompts.mjs';

const childPath = 'modules/child';
const parentFile = 'parent.txt';
const childFile = 'child.txt';
const noSubmodules = { unmeasuredSubmodules: [], submoduleCoverage: 'complete' };
const renderReview = (scope) => INSTRUCTIONS['codex-review']({}, scope);
const write = (repo, file, contents) => fs.writeFileSync(path.join(repo, file), contents, 'utf8');

function fixtureGit(repo, ...args) {
  const executable = gitExecutable();
  assert.ok(executable, 'Git is required for submodule review fixtures');
  const result = spawnSync(executable, ['-C', repo, ...args], {
    encoding: 'utf8', windowsHide: true, env: gitEnv(),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function commit(repo) {
  fixtureGit(repo, '-c', 'user.name=Review test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Record fixture');
}

function init(repo, file) {
  fs.mkdirSync(repo);
  fixtureGit(repo, 'init', '--quiet');
  write(repo, file, 'baseline\n');
  fixtureGit(repo, 'add', '--', file);
  commit(repo);
}

function submoduleFixture(tree) {
  const source = path.join(tree, 'source');
  const parent = path.join(tree, 'parent');
  init(source, childFile);
  init(parent, parentFile);
  const base = fixtureGit(parent, 'rev-parse', 'HEAD');
  fixtureGit(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', '--', source, childPath);
  commit(parent);
  return { parent, child: path.join(parent, childPath), base };
}

for (const state of ['dirty', 'clean']) {
  test(`uncommitted review lists a ${state} child as unmeasured without listing its files`, () =>
    withTempTree('review-submodule-', (tree) => {
      const { parent, child } = submoduleFixture(tree);
      const head = fixtureGit(child, 'rev-parse', 'HEAD');
      if (state === 'dirty') write(child, childFile, 'uncommitted edit\n');
      assert.equal(fixtureGit(child, 'status', '--porcelain'), state === 'dirty' ? `M ${childFile}` : '');
      assert.equal(fixtureGit(child, 'rev-parse', 'HEAD'), head);

      const scope = reviewScope(parent, 'uncommitted');
      assert.deepEqual(scope.files, []);
      assert.deepEqual(scope.unmeasuredSubmodules, [childPath]);
      assert.equal(scope.submoduleCoverage, 'complete');
      const prompt = renderReview(scope);
      assert.match(prompt, /Affected files:\n- \(no confirmed affected paths\)\n\nSubmodules \(internal changes unmeasured\):\n/);
      assert.ok(prompt.includes('The bridge did not measure changes inside these submodules. Inspect them directly.'));
      assert.ok(prompt.includes(`\n- ${childPath}\n`));
      assert.ok(!prompt.includes(childFile));
      assert.doesNotMatch(prompt, /git showed no changes/);
    }));
}

test('a staged gitlink move remains an affected path alongside a parent edit', () =>
  withTempTree('review-submodule-moved-', (tree) => {
    const { parent, child } = submoduleFixture(tree);
    write(child, childFile, 'child commit\n');
    fixtureGit(child, 'add', '--', childFile);
    commit(child);
    fixtureGit(parent, 'add', '--', childPath);
    write(parent, parentFile, 'parent edit\n');

    const scope = reviewScope(parent, 'uncommitted');
    assert.deepEqual(scope.files, [childPath, parentFile]);
    assert.deepEqual(scope.unmeasuredSubmodules, [childPath]);
    assert.equal(scope.submoduleCoverage, 'complete');
    const prompt = renderReview(scope);
    assert.ok(prompt.includes(`Affected files:\n- ${childPath}\n- ${parentFile}\n\nSubmodules`));
    assert.equal(prompt.split(`\n- ${childPath}\n`).length, 3);
  }));

test('an uncommitted review with no gitlinks keeps the original empty prompt line', () =>
  withTempTree('review-no-submodule-', (tree) => {
    const repo = path.join(tree, 'repo');
    init(repo, parentFile);

    const scope = reviewScope(repo, 'uncommitted');
    assert.deepEqual(scope, {
      label: 'uncommitted changes (staged, unstaged, untracked)',
      diffCommand: 'git status --porcelain && git diff HEAD',
      files: [],
      ...noSubmodules,
    });
    const prompt = renderReview(scope);
    assert.match(prompt, /Affected files:\n- \(empty: git showed no changes in this scope\)\n\nPriorities/);
  }));

test('a failed gitlink listing warns about incomplete coverage', () =>
  withTempTree('review-submodule-unavailable-', (tree) => {
    const scope = reviewScope(path.join(tree, 'absent'), 'uncommitted');
    assert.deepEqual(scope.files, []);
    assert.deepEqual(scope.unmeasuredSubmodules, []);
    assert.equal(scope.submoduleCoverage, 'incomplete');
    const prompt = renderReview(scope);
    assert.match(prompt, /Affected files:\n- \(no confirmed affected paths\)\n\nSubmodule coverage is incomplete\./);
    assert.doesNotMatch(prompt, /git showed no changes/);
  }));

test('OW-145: review scope rejects a malformed selector before reading Git', () => {
  for (const changeset of ['bas:main', 'base:', 'commit:', 'base:two words']) {
    assert.throws(() => reviewScope(null, changeset), {
      name: 'TypeError', message: `Unknown changeset: ${JSON.stringify(changeset)}`,
    });
  }
});

test('base and commit reviews show the recorded gitlink change without an unmeasured list', () =>
  withTempTree('review-submodule-changesets-', (tree) => {
    const { parent, base } = submoduleFixture(tree);
    const head = fixtureGit(parent, 'rev-parse', 'HEAD');
    for (const changeset of [`base:${base}`, `commit:${head}`]) {
      const scope = reviewScope(parent, changeset);
      assert.deepEqual(scope.files, ['.gitmodules', childPath]);
      assert.deepEqual(scope.unmeasuredSubmodules, []);
      assert.equal(scope.submoduleCoverage, 'complete');
      assert.ok(renderReview(scope).includes(`Affected files:\n- .gitmodules\n- ${childPath}\n\nPriorities`));
    }
  }));
