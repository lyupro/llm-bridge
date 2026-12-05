import assert from 'node:assert/strict';
import test from 'node:test';
import { isGitCommitId } from '../src/home/lib/git-commit-id.mjs';

test('accepts full lowercase SHA-1 and SHA-256 commit IDs', () => {
  assert.equal(isGitCommitId('a1'.repeat(20)), true);
  assert.equal(isGitCommitId('a1'.repeat(32)), true);
});

test('rejects commit IDs of any other length', () => {
  for (const length of [39, 41, 63, 65]) {
    assert.equal(isGitCommitId('a'.repeat(length)), false, `length ${length}`);
  }
});

test('rejects uppercase, non-hex characters, whitespace, and non-strings', () => {
  for (const length of [40, 64]) {
    assert.equal(isGitCommitId('A'.repeat(length)), false);
    assert.equal(isGitCommitId('a'.repeat(length - 1) + 'g'), false);
    assert.equal(isGitCommitId('a'.repeat(length) + '\n'), false);
    assert.equal(isGitCommitId(['a'.repeat(length)]), false);
  }
  assert.equal(isGitCommitId(null), false);
});
