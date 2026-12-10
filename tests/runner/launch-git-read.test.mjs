import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { runGit } from '../../src/home/lib/runner/git-exec.mjs';
import { reviewGitReadCommands } from '../../src/home/lib/runner/git-read-prompt.mjs';
import { publishGitReadBinding } from '../../src/home/lib/runner/git-read-publish.mjs';
import { prepareGitRead } from '../../src/home/lib/runner/launch-git-read.mjs';
import { withTempTree } from '../temp-tree.mjs';

function git(repoRoot, ...args) {
  const result = runGit(repoRoot, args);
  assert.ifError(result.error);
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function reviewRepository(repoRoot) {
  git(repoRoot, 'init', '-b', 'review-work');
  git(repoRoot, 'config', 'user.name', 'Launch Git Read Tests');
  git(repoRoot, 'config', 'user.email', 'launch-git-read@example.test');
  git(repoRoot, 'config', 'commit.gpgSign', 'false');
  git(repoRoot, 'commit', '--allow-empty', '-m', 'Base');
  git(repoRoot, 'branch', 'review-base');
  fs.writeFileSync(path.join(repoRoot, 'changed.txt'), 'reviewed\n', 'utf8');
  git(repoRoot, 'add', '--', 'changed.txt');
  git(repoRoot, 'commit', '-m', 'Change');
}

function prepareReview(repoRoot, changeset) {
  return prepareGitRead({ opts: { agent: 'codex-review', phase: 'default', changeset }, repoRoot, parentDir: null });
}

function assertUsageRefusal({ refusal }, detail) {
  assert.equal(refusal.action, 'usage');
  assert.equal(refusal.exit, EXIT.USAGE);
  assert.ok(refusal.text.includes(detail), refusal.text);
  assert.equal(refusal.text.split('\n').at(-1), orderDiagnosticMessage('run-not-created'));
}

test('D32 gives uncommitted reviews a grant for the measured paths', () => withTempTree('launch-git-uncommitted-', (repoRoot) => {
  reviewRepository(repoRoot);
  fs.writeFileSync(path.join(repoRoot, 'changed.txt'), 'unstaged\n', 'utf8');
  fs.writeFileSync(path.join(repoRoot, 'untracked.txt'), 'new\n', 'utf8');
  const { reviewScope, gitReadGrant } = prepareReview(repoRoot, 'uncommitted');
  assert.deepEqual(reviewScope.files, ['changed.txt', 'untracked.txt']);
  assert.deepEqual(gitReadGrant, {
    paths: { kind: 'listed', list: reviewScope.files },
    operations: ['status', 'diff-head'],
    target: { kind: 'uncommitted' },
    history: null,
  });
}));

test('D32 keeps the historical scope and grant pinned after the base branch moves', () => withTempTree('launch-git-base-', (repoRoot) => {
  reviewRepository(repoRoot);
  const base = git(repoRoot, 'rev-parse', 'review-base');
  const { reviewScope, gitReadGrant } = prepareReview(repoRoot, 'base:review-base');
  git(repoRoot, 'branch', '-f', 'review-base', 'HEAD');
  assert.notEqual(git(repoRoot, 'rev-parse', 'review-base'), base);
  assert.deepEqual(prepareReview(repoRoot, 'base:review-base').reviewScope.files, []);
  assert.equal(reviewScope.label, `branch changes against base ${base}`);
  assert.equal(reviewScope.diffCommand, reviewGitReadCommands({ kind: 'base' }));
  assert.deepEqual(reviewScope.files, ['changed.txt']);
  assert.deepEqual(gitReadGrant, {
    paths: { kind: 'listed', list: ['changed.txt'] },
    operations: ['diff-base'],
    target: { kind: 'base', commit: base },
    history: null,
  });
}));

test('D32 expands a short commit ID for the review scope and grant', () => withTempTree('launch-git-commit-', (repoRoot) => {
  reviewRepository(repoRoot);
  const commit = git(repoRoot, 'rev-parse', 'HEAD');
  const { reviewScope, gitReadGrant } = prepareReview(repoRoot, `commit:${commit.slice(0, 12)}`);
  assert.equal(reviewScope.label, `commit ${commit}`);
  assert.equal(reviewScope.diffCommand, reviewGitReadCommands({ kind: 'commit', commit }));
  assert.deepEqual(reviewScope.files, ['changed.txt']);
  assert.deepEqual(gitReadGrant.target, { kind: 'commit', commit });
  assert.deepEqual(gitReadGrant.operations, ['show']);
}));

test('D32 refuses an unknown review base with the ref and run diagnostic', () => withTempTree('launch-git-unknown-', (repoRoot) => {
  reviewRepository(repoRoot);
  assertUsageRefusal(prepareReview(repoRoot, 'base:unknown-base'), 'unknown-base');
}));

function historyGrant(list) {
  return {
    reviewScope: null,
    parentLaunchId: null,
    gitReadGrant: {
      paths: { kind: 'listed', list },
      operations: ['log', 'show'],
      target: { kind: 'none' },
      history: { maxCount: 50 },
    },
  };
}

test('D32 uses the gated advisor task and phase to prepare the history grant', () => {
  const opts = { agent: 'codex-advisor', phase: 'advise' };
  const advisorTask = { paths: ['src/main.mjs'], decisions: 'docs/ledger.md', scope: { missing_paths: ['src/extra.mjs'] } };
  assert.deepEqual(prepareGitRead({ opts, advisorTask, parentDir: null }), historyGrant(['src/main.mjs', 'docs/ledger.md', 'src/extra.mjs']));
  assertUsageRefusal(prepareGitRead({ opts, advisorTask: { ...advisorTask, decisions: '../outside.md' }, parentDir: null }), '../outside.md');
});

test('D32 uses the gated arbiter task paths to prepare the history grant', () => {
  const arbiterInput = { input: { task: { paths: ['src/main.mjs'] }, evidence: [{ paths: ['prior.txt'] }] } };
  assert.deepEqual(prepareGitRead({ opts: { agent: 'codex-arbiter' }, arbiterInput, parentDir: null }), historyGrant(['src/main.mjs']));
});

test('D32 gives scout and build passes no git-read grant', () => {
  const empty = { reviewScope: null, gitReadGrant: null, parentLaunchId: null };
  assert.deepEqual(prepareGitRead({ opts: { agent: 'codex-scout' }, parentDir: null }), empty);
  assert.deepEqual(prepareGitRead({ opts: { agent: 'codex-build' }, parentDir: null }), empty);
});

function publishParent(parentDir) {
  const { gitReadGrant: grant } = historyGrant(['frozen.mjs']);
  const { recordFile, digest, launchId } = publishGitReadBinding({
    runDir: parentDir, grant, agent: 'codex-advisor', phase: 'advise', repoRoot: parentDir,
    budgetMinutes: 10, now: new Date(), homeRoot: parentDir,
  });
  fs.writeFileSync(path.join(parentDir, 'worker.json'), JSON.stringify({
    git_read: { record_file: recordFile, digest, launch_id: launchId },
  }), 'utf8');
  return { grant, launchId, recordFile };
}

test('D32 resumes with the frozen grant without preparing a new review scope', () => withTempTree('launch-git-resume-', (parentDir) => {
  const { grant, launchId } = publishParent(parentDir);
  const opts = new Proxy({}, { get: () => assert.fail('Resume must use the frozen git-read grant.') });
  assert.deepEqual(prepareGitRead({ opts, repoRoot: Symbol('unusable repository'), parentDir }), {
    reviewScope: null, gitReadGrant: grant, parentLaunchId: launchId,
  });
}));

test('D32 refuses a corrupt parent binding with the run diagnostic', () => withTempTree('launch-git-corrupt-', (parentDir) => {
  const { recordFile } = publishParent(parentDir);
  fs.appendFileSync(recordFile, '\n', 'utf8');
  const prepared = prepareGitRead({ repoRoot: parentDir, parentDir });
  assertUsageRefusal(prepared, 'corrupt-binding');
}));

test('the prepare-only caller can still defer a resume using only its name', () => {
  const opts = new Proxy({}, { get: () => assert.fail('Resume must defer new git-read preparation.') });
  assert.deepEqual(prepareGitRead({ opts, repoRoot: Symbol('unusable repository'), resumedFrom: 'prior-run' }), {
    reviewScope: null, gitReadGrant: null, parentLaunchId: null,
  });
});
