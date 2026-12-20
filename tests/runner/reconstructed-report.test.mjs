import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { renderAdvisorReport } from '../../src/home/lib/runner/advisor-report.mjs';
import { renderReconstructedReport } from '../../src/home/lib/runner/reconstructed-report.mjs';
import { renderReviewReport } from '../../src/home/lib/runner/review-report.mjs';
import { validAdvice } from '../meta/advisor-fixtures.mjs';

const run = 'a`run';
const name = 'result.json';
const bytesOf = (result) => Buffer.from(`\uFEFF  ${JSON.stringify(result)}\r\n`, 'utf8');

for (const [label, withDigest, evidence] of [
  ['verified source', true, 'The source matches the digest recorded with the verdict.'],
  ['unverified source', false, 'No answer digest was recorded with the verdict, so the source is unverified.'],
]) {
  test(`renders the exact provenance block (${label})`, () => {
    const body = '# Notes\r\n\r\nRésumé.\r\n';
    const bytes = bytesOf({ report_markdown: body });
    const digest = createHash('sha256').update(bytes).digest('hex');
    const meta = { agent: 'codex-scout', ...(withDigest ? { answer_sha256: digest } : {}) };
    assert.equal(renderReconstructedReport({ run, name, bytes, meta }),
      '# Reconstructed later, unattested\n\n' +
      '> This Markdown was rendered after the run from its saved answer. It was not attested at verdict time.\n' +
      '>\n> Run ``a`run`` · Role `codex-scout`\n' +
      `>\n> Source \`result.json\` · SHA-256 \`${digest}\`\n` +
      `>\n> ${evidence}\n\n${body}\n`);
  });
}

test('uses the attested advisor and review bodies and records the advisor phase in the block', () => {
  const advice = validAdvice();
  const advisor = renderReconstructedReport({
    run, name, bytes: bytesOf(advice), meta: { agent: 'codex-advisor', phase: 'advise' },
  });
  assert.ok(advisor.includes('Role `codex-advisor/advise`'));
  assert.ok(advisor.endsWith('\n\n' + renderAdvisorReport({ run, result: advice })));
  const result = { verdict: 'approve', summary: 'Complete review.', findings: [], next_steps: [] };
  const review = renderReconstructedReport({
    run, name: 'review.json', bytes: bytesOf(result), meta: { agent: 'codex-review' },
  });
  assert.ok(review.endsWith('\n\n' + renderReviewReport({ run, result })));
});

test('the legacy advisor exception requires an absent field and applies only during reconstruction', () => {
  const { already_decided, ...result } = validAdvice();
  assert.throws(() => renderAdvisorReport({ run, result }), TypeError);
  const meta = { agent: 'codex-advisor', phase: 'advise' };
  const report = renderReconstructedReport({ run, name, bytes: bytesOf(result), meta });
  assert.ok(report.endsWith('## Already decided\n\nNot recorded in this answer.\n'));
  for (const decision of [null, [], {}, 'not-checked', { status: 'invalid', address: null },
    { status: already_decided.status, address: 0 }, { ...already_decided, extra: true }]) {
    const bytes = bytesOf({ ...result, already_decided: decision });
    assert.throws(() => renderReconstructedReport({ run, name, bytes, meta }), /malformed already_decided/);
  }
});
