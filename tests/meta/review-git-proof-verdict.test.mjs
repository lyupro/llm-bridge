/** Plan_85 D41 grades the current runner's evidence after the older verdict checks. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveStatus } from '../../src/home/lib/meta/verdict.mjs';
import { collect } from '../../src/home/lib/write-meta.mjs';
import { buildResult, legacyVerifiedReviewEvidence, makeRun, provenReviewEvidence } from './test-fixtures.mjs';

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
  ['null summary', null, 'no runner evidence'],
  ['non-plain summary', Object.assign(new Date(0), provenReviewEvidence()), 'no runner evidence'],
  ['unsupported version', { ...provenReviewEvidence(), version: 3 }, 'no runner evidence'],
  ['empty required list', { ...legacyVerifiedReviewEvidence(), required: [] }, 'no runner evidence'],
  ['invalid missing list', { ...legacyVerifiedReviewEvidence(), missing: null }, 'no runner evidence'],
  ['capture loss before missing calls and delivery', {
    ...legacyVerifiedReviewEvidence(), capture_lost: 'event-log-budget', missing: ['diff-head'], delivery: 'unverified',
  }, 'capture lost (event-log-budget). Unproven diff-head'],
  ['absent capture state', { ...legacyVerifiedReviewEvidence(), capture_lost: undefined },
    'capture lost (unknown). Unproven status, diff-head'],
  ['missing calls before delivery', {
    ...legacyVerifiedReviewEvidence(), missing: ['diff-head'], delivery: 'unverified',
  }, 'unproven diff-head'],
  ['unverified delivery', { ...legacyVerifiedReviewEvidence(), delivery: 'unverified' },
    'delivery unverified for status, diff-head'],
  ['absent delivery', { ...legacyVerifiedReviewEvidence(), delivery: undefined },
    'delivery unverified for status, diff-head'],
  ['legacy verified delivery', legacyVerifiedReviewEvidence(), 'legacy evidence cannot verify delivery'],
]) {
  test(`review Git proof refuses ${label}`, () => {
    assert.deepEqual(verdict(evidence), { status: 'FAIL', reason: `${rule}: ${cause}`, rule });
  });
}

test('a valid version 2 summary allows a review with findings to finish OK', async () => {
  const proof = provenReviewEvidence();
  const nullPrototypeProof = Object.assign(Object.create(null), proof, {
    delivered: proof.delivered.toReversed().map((entry) => Object.assign(Object.create(null), entry, { output_bytes: 0 })),
  });
  for (const summary of [proof, nullPrototypeProof]) {
    assert.deepEqual(verdict(summary), { status: 'OK', reason: null, rule: null });
  }
  const dir = makeRun({ file: 'review.json', result: review });
  const { meta } = await collect(dir, 'codex-review', 0, { gitReadEvidence: proof });
  assert.equal(meta.status, 'OK');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'review.json'), 'utf8')), review);
});

// Plan_85 D44 (6) requires malformed evidence to fail before any reported gap can mask it.
for (const [label, damage] of [
  ['unknown key', (proof) => { proof.extra = true; }],
  ['unknown symbol key', (proof) => { proof[Symbol('extra')] = true; }],
  ['missing key', (proof) => { delete proof.capture_lost; }],
  ['non-array required', (proof) => { proof.required = 'status'; }],
  ['empty required', (proof) => { proof.required = []; }],
  ['duplicate required', (proof) => { proof.required.push('status'); }],
  ['unknown required operation', (proof) => { proof.required.push('unknown'); }],
  ['non-string required operation', (proof) => { proof.required.push(42); }],
  ['sparse required', (proof) => { proof.required.length += 1; }],
  ['invalid required value hidden by a custom iterator', (proof) => {
    proof.required[Symbol.iterator] = proof.required.values.bind(proof.required.slice());
    proof.required[0] = 'unknown';
  }],
  ['non-array missing', (proof) => { proof.missing = null; }],
  ['duplicate missing', (proof) => { proof.missing = ['status', 'status']; }],
  ['missing outside required', (proof) => { proof.missing = ['log']; }],
  ['non-array delivered', (proof) => { proof.delivered = null; }],
  ['non-plain delivered entry', (proof) => { proof.delivered[0] = Object.assign(new Date(0), proof.delivered[0]); }],
  ['extra delivered key', (proof) => { proof.delivered[0].extra = true; }],
  ['missing delivered key', (proof) => { delete proof.delivered[0].output_sha256; }],
  ['duplicate delivered operation', (proof) => { proof.delivered.push(proof.delivered[0]); }],
  ['delivered operation outside required', (proof) => { proof.delivered[0].operation = 'log'; }],
  ['negative output bytes', (proof) => { proof.delivered[0].output_bytes = -1; }],
  ['fractional output bytes', (proof) => { proof.delivered[0].output_bytes = 1.5; }],
  ['unsafe output bytes', (proof) => { proof.delivered[0].output_bytes = Number.MAX_SAFE_INTEGER + 1; }],
  ['uppercase digest', (proof) => { proof.delivered[0].output_sha256 = 'A'.repeat(64); }],
  ['short digest', (proof) => { proof.delivered[0].output_sha256 = 'a'.repeat(63); }],
  ['non-hex digest', (proof) => { proof.delivered[0].output_sha256 = 'g'.repeat(64); }],
  ['empty capture loss', (proof) => { proof.capture_lost = ''; }],
  ['non-string capture loss', (proof) => { proof.capture_lost = 42; }],
  ['unknown delivery state', (proof) => { proof.delivery = 'unknown'; }],
]) {
  test(`version 2 rejects ${label} as malformed`, () => {
    const proof = provenReviewEvidence();
    damage(proof);
    assert.deepEqual(verdict(proof), { status: 'FAIL', reason: `${rule}: malformed runner evidence`, rule });
  });
}

for (const [label, fields, cause] of [
  ['shape before capture loss', { delivered: null, capture_lost: 'event-log-budget' }, 'malformed runner evidence'],
  ['capture loss before missing calls', {
    capture_lost: 'event-log-budget', missing: ['diff-head'], delivery: 'unverified', delivered: [],
  }, 'capture lost (event-log-budget). Unproven diff-head'],
  ['capture loss without missing calls', { capture_lost: 'stream\nclosed', delivered: [] },
    'capture lost (stream closed). Unproven status, diff-head'],
  ['missing calls before unverified delivery', { missing: ['diff-head'], delivery: 'unverified', delivered: [] },
    'unproven diff-head'],
  ['unverified delivery before incomplete proof', { delivery: 'unverified', delivered: [] },
    'delivery unverified for status, diff-head'],
  ['incomplete proof with no deliveries', { delivered: [] }, 'delivery proof incomplete for status, diff-head'],
  ['incomplete proof with one delivery', { delivered: provenReviewEvidence().delivered.slice(0, 1) },
    'delivery proof incomplete for diff-head'],
]) {
  test(`version 2 reports ${label}`, () => {
    assert.deepEqual(verdict({ ...provenReviewEvidence(), ...fields }), { status: 'FAIL', reason: `${rule}: ${cause}`, rule });
  });
}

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
  const summary = { ...legacyVerifiedReviewEvidence(), required, delivery: 'unverified' };
  const capped = 'status, diff-head, diff-base, show, op-five +2';
  assert.equal(verdict({ ...summary, missing: required }).reason, `${rule}: unproven ${capped}`);
  assert.equal(verdict(summary).reason, `${rule}: delivery unverified for ${capped}`);
});

test('malformed diagnostic text stays bounded and on one line', () => {
  const summary = {
    ...legacyVerifiedReviewEvidence(), capture_lost: 'stream\n' + 'x'.repeat(500),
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
  const gitReadEvidence = { ...legacyVerifiedReviewEvidence(), delivery: 'unverified' };
  const { meta } = await collect(dir, 'codex-review', 0, { gitReadEvidence });
  assert.equal(meta.status, 'FAIL');
  assert.equal(meta.result_ok, true);
  assert.equal(meta.reason_rule, rule);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  assert.equal(saved.reason_rule, rule);
  assert.deepEqual(saved.git_read_evidence, gitReadEvidence);
  assert.equal(fs.readFileSync(reviewPath, 'utf8'), before);
});
