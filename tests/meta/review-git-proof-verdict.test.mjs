/** Plan_85 D41 grades the current runner's evidence after the older verdict checks. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveStatus } from '../../src/home/lib/meta/verdict.mjs';
import { collect } from '../../src/home/lib/write-meta.mjs';
import { buildResult, makeRun, provenReviewEvidence } from './test-fixtures.mjs';

const rule = 'git-evidence-unavailable';
const review = {
  verdict: 'needs-attention',
  findings: [{ severity: 'high', title: 'Validate the input' }],
};

function verdict(gitReadEvidence, overrides) {
  return resolveStatus({
    agent: 'codex-review', runDir: makeRun(), result: review, resultOk: true, exit: 0,
    gitReadEvidence, ...overrides,
  });
}

for (const [label, evidence, cause] of [
  ['absent summary', undefined, 'no runner evidence'],
  ['non-plain summary', Object.assign(new Date(0), provenReviewEvidence()), 'no runner evidence'],
  ['unsupported version', { ...provenReviewEvidence(), version: 2 }, 'no runner evidence'],
  ['empty required list', { ...provenReviewEvidence(), required: [] }, 'no runner evidence'],
  ['invalid missing list', { ...provenReviewEvidence(), missing: null }, 'no runner evidence'],
  ['capture loss before missing calls and delivery', {
    ...provenReviewEvidence(), capture_lost: 'event-log-budget', missing: ['diff-head'], delivery: 'unverified',
  }, 'capture lost (event-log-budget). Unproven diff-head'],
  ['absent capture state', { ...provenReviewEvidence(), capture_lost: undefined },
    'capture lost (unknown). Unproven status, diff-head'],
  ['missing calls before delivery', {
    ...provenReviewEvidence(), missing: ['diff-head'], delivery: 'unverified',
  }, 'unproven diff-head'],
  ['unverified delivery', { ...provenReviewEvidence(), delivery: 'unverified' },
    'delivery unverified for status, diff-head'],
  ['absent delivery', { ...provenReviewEvidence(), delivery: undefined },
    'delivery unverified for status, diff-head'],
]) {
  test(`review Git proof refuses ${label}`, () => {
    assert.deepEqual(verdict(evidence), { status: 'FAIL', reason: `${rule}: ${cause}`, rule });
  });
}

test('a valid runner summary allows a review with findings to finish OK', () => {
  for (const summary of [provenReviewEvidence(), Object.assign(Object.create(null), provenReviewEvidence())]) {
    assert.deepEqual(verdict(summary), { status: 'OK', reason: null, rule: null });
  }
});

test('empty result and nonzero exit retain their pre-proof reasons', () => {
  assert.deepEqual(verdict(undefined, { result: null, resultOk: false }), {
    status: 'FAIL', reason: 'result is empty, exit=0', rule: null,
  });
  assert.deepEqual(verdict(undefined, { exit: 7 }), {
    status: 'FAIL', reason: 'result exists, but exit=7: ', rule: null,
  });
});

test('a non-review success needs no Git-read summary', async () => {
  const dir = makeRun({ result: buildResult([]) });
  const { meta } = await collect(dir, 'codex-build', 0);
  assert.equal(meta.status, 'OK');
  assert.equal(meta.reason_rule, null);
});

test('review proof lists at most five unproven operations and the remainder count', () => {
  const required = ['status', 'diff-head', 'diff-base', 'show', 'op-five', 'op-six', 'op-seven'];
  const summary = { ...provenReviewEvidence(), required, delivery: 'unverified' };
  const capped = 'status, diff-head, diff-base, show, op-five +2';
  assert.equal(verdict({ ...summary, missing: required }).reason, `${rule}: unproven ${capped}`);
  assert.equal(verdict(summary).reason, `${rule}: delivery unverified for ${capped}`);
});

test('malformed diagnostic text stays bounded and on one line', () => {
  const summary = {
    ...provenReviewEvidence(), capture_lost: 'stream\n' + 'x'.repeat(500),
    required: ['status\n' + 'y'.repeat(500)],
  };
  const { reason } = verdict(summary);
  assert.match(reason, /^git-evidence-unavailable: capture lost \(stream x+\)\. Unproven status y+$/);
  assert.doesNotMatch(reason, /[\r\n]/);
  assert.ok(reason.length < 200);
});

test('collect persists the proof failure and preserves the partial review bytes', async () => {
  const dir = makeRun({ file: 'review.json', result: review });
  const reviewPath = path.join(dir, 'review.json');
  const before = fs.readFileSync(reviewPath, 'utf8');
  const gitReadEvidence = { ...provenReviewEvidence(), delivery: 'unverified' };
  const { meta } = await collect(dir, 'codex-review', 0, { gitReadEvidence });
  assert.equal(meta.status, 'FAIL');
  assert.equal(meta.result_ok, true);
  assert.equal(meta.reason_rule, rule);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  assert.equal(saved.reason_rule, rule);
  assert.deepEqual(saved.git_read_evidence, gitReadEvidence);
  assert.equal(fs.readFileSync(reviewPath, 'utf8'), before);
});
