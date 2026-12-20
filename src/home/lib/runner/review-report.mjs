/** Renders the review's recorded verdict and puts findings in severity order (OW-142 D2). */
import { field, integer, quote, reportHeader, reportList } from './report-markdown.mjs';

export function renderReviewReport({ run, result }) {
  const findings = new Map([
    ['critical', []], ['high', []], ['medium', []], ['low', []],
  ]);
  if (!Array.isArray(result.findings)) throw new TypeError('Expected review findings to be an array.');
  for (const finding of result.findings) {
    const group = findings.get(finding.severity);
    if (!group) throw new TypeError('Unknown review finding severity.');
    group.push(finding);
  }
  return [
    '# Review report',
    reportHeader(run, 'codex-review'),
    '## Verdict',
    quote(result.verdict),
    '## Summary',
    quote(result.summary),
    '## Findings',
    ...Array.from(findings, ([severity, group]) => [
      `### ${severity}`,
      ...reportList(group, (finding, index) => [
        `#### Finding ${index + 1}`,
        field('Title', finding.title),
        field('Body', finding.body),
        field('File', finding.file),
        `Lines: ${integer(finding.line_start)}–${integer(finding.line_end)}`,
        field('Confidence', finding.confidence),
        field('Recommendation', finding.recommendation),
      ].join('\n\n')),
    ].join('\n\n')),
    '## Next steps',
    ...reportList(result.next_steps, (text) => quote(text)),
  ].join('\n\n') + '\n';
}
