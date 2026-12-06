import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parseAdvisorTask } from '../../src/home/lib/meta/advisor-task.mjs';
import { decodeBindingRecord, encodeBindingRecord, GIT_READ_PROTOCOL } from '../../src/home/lib/runner/git-binding.mjs';
import { runGit } from '../../src/home/lib/runner/git-exec.mjs';
import { gitReadGrant, GIT_READ_HISTORY_MAX } from '../../src/home/lib/runner/git-read-grant.mjs';
import { readReviewScope } from '../../src/home/lib/runner/review-scope.mjs';
import { makeTempTree } from '../temp-tree.mjs';

function assertGrant(input, expected) {
  const grant = gitReadGrant(input);
  assert.deepEqual(grant, expected);
  const { bytes, digest } = encodeBindingRecord({
    protocolVersion: GIT_READ_PROTOCOL,
    launchId: 'launch-1',
    homeId: 'home-1',
    superproject: input.repoRoot ?? process.cwd(),
    role: input.agent,
    phase: input.phase ?? null,
    grant,
    expiresAt: '2026-12-06T21:00:00.000Z',
  });
  assert.deepEqual(decodeBindingRecord(bytes, digest).grant, expected);
  return grant;
}

function git(repoRoot, ...args) {
  const result = runGit(repoRoot, args);
  assert.ifError(result.error);
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function reviewRepository() {
  const repoRoot = makeTempTree('git-read-grant-');
  git(repoRoot, 'init', '-b', 'review-work');
  git(repoRoot, 'config', 'user.name', 'Git Read Grant Tests');
  git(repoRoot, 'config', 'user.email', 'git-read-grant@example.test');
  git(repoRoot, 'config', 'commit.gpgSign', 'false');
  git(repoRoot, 'commit', '--allow-empty', '-m', 'Base');
  const base = git(repoRoot, 'rev-parse', 'HEAD');
  git(repoRoot, 'branch', 'admitted-base');
  fs.writeFileSync(path.join(repoRoot, 'changed.txt'), 'reviewed\n', 'utf8');
  git(repoRoot, 'add', '--', 'changed.txt');
  git(repoRoot, 'commit', '-m', 'Change');
  const head = git(repoRoot, 'rev-parse', 'HEAD');
  return { repoRoot, base, head };
}

function historyGrant(list) {
  return {
    paths: { kind: 'listed', list },
    operations: ['log', 'show'],
    target: { kind: 'none' },
    history: { maxCount: 50 },
  };
}

test('D31 freezes uncommitted review paths with status and diff-head only', () => {
  const files = ['src/évidence.mjs', 'docs/plan.md'];
  const grant = assertGrant({ agent: 'codex-review', reviewScope: { files } }, {
    paths: { kind: 'listed', list: ['src/évidence.mjs', 'docs/plan.md'] },
    operations: ['status', 'diff-head'],
    target: { kind: 'uncommitted' },
    history: null,
  });
  files.push('other.txt');
  assert.deepEqual(grant.paths.list, ['src/évidence.mjs', 'docs/plan.md']);
});

test('D31 accepts the literal uncommitted changeset that order options default to', () => {
  assertGrant({ agent: 'codex-review', changeset: 'uncommitted', reviewScope: { files: ['a.txt'] } }, {
    paths: { kind: 'listed', list: ['a.txt'] },
    operations: ['status', 'diff-head'],
    target: { kind: 'uncommitted' },
    history: null,
  });
});

test('D31 preserves an empty uncommitted review scope', () => {
  assertGrant({ agent: 'codex-review', changeset: '', reviewScope: { files: [] } }, {
    paths: { kind: 'listed', list: [] },
    operations: ['status', 'diff-head'],
    target: { kind: 'uncommitted' },
    history: null,
  });
});

test('D31 pins base and commit reviews to their full commit IDs', () => {
  const { repoRoot, base, head } = reviewRepository();
  const baseChangeset = 'base:admitted-base';
  assertGrant({
    agent: 'codex-review', changeset: baseChangeset, repoRoot,
    reviewScope: readReviewScope(repoRoot, baseChangeset),
  }, {
    paths: { kind: 'listed', list: ['changed.txt'] },
    operations: ['diff-base'],
    target: { kind: 'base', commit: base },
    history: null,
  });

  const commitChangeset = `commit:${head.slice(0, 12)}`;
  assertGrant({
    agent: 'codex-review', changeset: commitChangeset, repoRoot,
    reviewScope: readReviewScope(repoRoot, commitChangeset),
  }, {
    paths: { kind: 'listed', list: ['changed.txt'] },
    operations: ['show'],
    target: { kind: 'commit', commit: head },
    history: null,
  });
});

test('D31 refuses unresolved review targets and unsupported changesets', () => {
  const { repoRoot } = reviewRepository();
  const input = { agent: 'codex-review', repoRoot, reviewScope: { files: [] } };
  assert.throws(() => gitReadGrant({ ...input, changeset: 'base:unknown-base' }),
    /Cannot resolve git-read review base "unknown-base"/);
  assert.throws(() => gitReadGrant({ ...input, changeset: 'commit:unknown-commit' }),
    /Cannot resolve git-read review commit "unknown-commit"/);
  assert.throws(() => gitReadGrant({ ...input, changeset: 'unknown-mode' }), /Invalid git-read review changeset/);
});

test('D31 bounds advisor history to task paths, the ledger and advise-phase additions', () => {
  const advisorTask = {
    ...parseAdvisorTask('## Paths\n- src/main.mjs\n- README.md\n- src/main.mjs'),
    decisions: 'docs/decisions.md',
    scope: { missing_paths: ['README.md', 'docs/decisions.md', 'src/extra.mjs', 'src/extra.mjs'] },
  };
  assert.equal(GIT_READ_HISTORY_MAX, 50);
  assertGrant({ agent: 'codex-advisor', phase: 'scope', advisorTask },
    historyGrant(['src/main.mjs', 'README.md', 'docs/decisions.md']));
  assertGrant({ agent: 'codex-advisor', phase: 'advise', advisorTask },
    historyGrant(['src/main.mjs', 'README.md', 'docs/decisions.md', 'src/extra.mjs']));
  assertGrant({ agent: 'codex-advisor', phase: 'scope', advisorTask: { ...advisorTask, decisions: null } },
    historyGrant(['src/main.mjs', 'README.md']));
});

test('D31 grants arbiter history for task Paths alone', () => {
  const arbiterInput = {
    input: { task: { paths: ['src/main.mjs', 'docs/context.md'] }, evidence: [{ paths: ['prior.txt'] }] },
  };
  assertGrant({ agent: 'codex-arbiter', arbiterInput }, historyGrant(['src/main.mjs', 'docs/context.md']));
});

test('D31 grants no Git access to scout, build or unknown agents', () => {
  assert.equal(gitReadGrant({ agent: 'codex-scout' }), null);
  assert.equal(gitReadGrant({ agent: 'codex-build' }), null);
  assert.equal(gitReadGrant({ agent: 'codex-unknown' }), null);
});

test('D31 rejects invalid entries from every admitted path source', () => {
  const invalidPath = /Invalid git binding field: grant\.paths\.list/;
  assert.throws(() => gitReadGrant({ agent: 'codex-review', reviewScope: { files: ['../outside.txt'] } }), invalidPath);
  assert.throws(() => gitReadGrant({ agent: 'codex-advisor', advisorTask: { paths: ['C:\\outside.txt'] } }), invalidPath);
  assert.throws(() => gitReadGrant({
    agent: 'codex-advisor', phase: 'scope', advisorTask: { paths: ['inside.txt'], decisions: '../ledger.md' },
  }), invalidPath);
  assert.throws(() => gitReadGrant({
    agent: 'codex-advisor', phase: 'advise', advisorTask: { paths: [], scope: { missing_paths: ['dir/../outside'] } },
  }), invalidPath);
  assert.throws(() => gitReadGrant({
    agent: 'codex-arbiter', arbiterInput: { input: { task: { paths: ['/outside.txt'] } } },
  }), invalidPath);
});
