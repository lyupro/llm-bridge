import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderReviewReport } from '../../src/home/lib/runner/review-report.mjs';

const result = {
  verdict: 'needs-attention',
  summary: 'Résumé\r\n## Forged heading\r```md\n`inline`\n```',
  findings: [
    { severity: 'low', title: 'Documentation gap', body: 'The command has no example.',
      file: 'docs/guide.md', line_start: 2, line_end: 2, confidence: 'medium', recommendation: 'Add an example.' },
    { severity: 'critical', title: 'Lost state', body: 'First line\n> nested quote\nLast line',
      file: 'src/entrée`v2.mjs', line_start: 5, line_end: 9, confidence: 'high',
      recommendation: 'Retain the witness.\r\nCheck the replay.' },
  ],
  next_steps: ['Verify with Unicode: Ω.', 'Inspect the second result.'],
};

const golden = [
  "# Review report",
  "",
  "- Run: `review-1`",
  "- Role: `codex-review`",
  "",
  "## Verdict",
  "",
  "> needs-attention",
  "",
  "## Summary",
  "",
  "> Résumé",
  "> ## Forged heading",
  "> ```md",
  "> `inline`",
  "> ```",
  "",
  "## Findings",
  "",
  "### critical",
  "",
  "#### Finding 1",
  "",
  "Title",
  "",
  "> Lost state",
  "",
  "Body",
  "",
  "> First line",
  "> > nested quote",
  "> Last line",
  "",
  "File",
  "",
  "> src/entrée`v2.mjs",
  "",
  "Lines: 5–9",
  "",
  "Confidence",
  "",
  "> high",
  "",
  "Recommendation",
  "",
  "> Retain the witness.",
  "> Check the replay.",
  "",
  "### high",
  "",
  "None.",
  "",
  "### medium",
  "",
  "None.",
  "",
  "### low",
  "",
  "#### Finding 1",
  "",
  "Title",
  "",
  "> Documentation gap",
  "",
  "Body",
  "",
  "> The command has no example.",
  "",
  "File",
  "",
  "> docs/guide.md",
  "",
  "Lines: 2–2",
  "",
  "Confidence",
  "",
  "> medium",
  "",
  "Recommendation",
  "",
  "> Add an example.",
  "",
  "## Next steps",
  "",
  "> Verify with Unicode: Ω.",
  "",
  "> Inspect the second result.",
  "",
].join('\n');

test('review Markdown renders all fields and sorts findings by severity without altering the answer', () => {
  const input = { run: 'review-1', result };
  assert.equal(renderReviewReport(input), golden);
  assert.equal(renderReviewReport(input), golden);
  assert.equal(result.findings[0].severity, 'low');
});

test('review Markdown names empty finding groups and next steps', () => {
  const report = renderReviewReport({
    run: 'review-1', result: { verdict: 'approve', summary: 'Approved.', findings: [], next_steps: [] },
  });
  assert.ok(report.endsWith('## Findings\n\n### critical\n\nNone.\n\n### high\n\nNone.\n\n' +
    '### medium\n\nNone.\n\n### low\n\nNone.\n\n## Next steps\n\nNone.\n'));
});
