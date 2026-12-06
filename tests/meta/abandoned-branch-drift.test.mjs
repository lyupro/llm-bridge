/** Guards abandonedBranchDrift's detection of detached worktrees left by abandoned runs. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { abandonedBranchDrift } from '../../src/home/lib/meta/run-state.mjs';
import { makeChainRoot } from './test-fixtures.mjs';

// One abandoned pass of a build run against /repo/a, which is the only shape this check
// looks at. `state` goes through the fixture rather than a second status.json written on
// top of it: a test that rewrites the fixture's own artifact stops testing the fixture.
const abandonedRoot = (runs) =>
  makeChainRoot(runs.map((run) => ({ repo: '/repo/a', ...run, state: 'abandoned' })));

test('abandoned detached run reports the recorded branch', () => {
  const root = abandonedRoot([{ name: 'abandoned', branchBefore: 'master' }]);
  assert.deepEqual(abandonedBranchDrift(root, '/repo/a', ''), { run: 'abandoned', branch: 'master' });
});

test('abandoned branch drift clears when the repository is back on the branch', () => {
  const root = abandonedRoot([{ name: 'abandoned', branchBefore: 'master' }]);
  assert.equal(abandonedBranchDrift(root, '/repo/a', 'master'), null);
});

test('abandoned branch drift ignores normal work on another branch', () => {
  const root = abandonedRoot([{ name: 'abandoned', branchBefore: 'master' }]);
  assert.equal(abandonedBranchDrift(root, '/repo/a', 'feature'), null);
});

test('abandoned run with an empty branch snapshot is ignored', () => {
  const root = abandonedRoot([{ name: 'abandoned', branchBefore: '' }]);
  assert.equal(abandonedBranchDrift(root, '/repo/a', ''), null);
});

test('finished run with branch artifacts is ignored', () => {
  const root = makeChainRoot([{ name: 'finished', repo: '/repo/a', branchBefore: 'master' }]);
  assert.equal(abandonedBranchDrift(root, '/repo/a', ''), null);
});

test('abandoned run from another repository is ignored', () => {
  const root = abandonedRoot([{ name: 'other', repo: '/repo/b', branchBefore: 'master' }]);
  assert.equal(abandonedBranchDrift(root, '/repo/a', ''), null);
});

test('newest abandoned run wins', () => {
  const root = abandonedRoot([
    { name: 'older', branchBefore: 'master', at: '2026-08-01' },
    { name: 'newer', branchBefore: 'feature', at: '2026-08-02' },
  ]);
  assert.deepEqual(abandonedBranchDrift(root, '/repo/a', ''), { run: 'newer', branch: 'feature' });
});
