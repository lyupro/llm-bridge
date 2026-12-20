/** Renders the advisor's recorded decision with the decision fields first (OW-142 D2). */
import { field, integer, quote, reportHeader, reportList } from './report-markdown.mjs';

function evidenceList(label, locations) {
  return [label, ...reportList(locations, ({ file, line_start: start, line_end: end }) =>
    `- Lines ${integer(start)}–${integer(end)}\n\n${quote(file, '  ')}`)];
}

function decisionSection(result, allowMissingAlreadyDecided) {
  // OW-142 D3 describes an old answer's missing field without filling in a decision for it.
  if (allowMissingAlreadyDecided && !Object.hasOwn(result, 'already_decided')) {
    return ['Not recorded in this answer.'];
  }
  const { already_decided: decision } = result;
  return [field('Status', decision.status), decision.address === null ? 'Address: none.' : field('Address', decision.address)];
}

export function renderAdvisorReport({ run, result, allowMissingAlreadyDecided }) {
  const { recommendation } = result;
  return [
    '# Advisor report',
    reportHeader(run, 'codex-advisor'),
    '## Recommendation',
    field('Option ID', recommendation.option_id),
    quote(recommendation.text),
    '## Rejected options',
    ...reportList(result.rejected, ({ option_id: id, cost }, index) => [
      `### Option ${index + 1}`, field('Option ID', id), field('Cost', cost),
    ].join('\n\n')),
    '## Strongest counterargument',
    quote(result.strongest_counterargument),
    '## Risk outcomes',
    ...reportList(result.risk_outcomes, ({ risk_id: id, outcome, note, evidence }, index) => [
      `### Risk ${index + 1}`, field('Risk ID', id), field('Outcome', outcome),
      field('Note', note), ...evidenceList('Evidence', evidence),
    ].join('\n\n')),
    '## Open questions',
    ...reportList(result.open_questions, (text) => quote(text)),
    '## Reasons',
    ...reportList(result.why, (text) => quote(text)),
    '## Question defect',
    quote(result.question_defect),
    '## Unlisted option',
    quote(result.unlisted_option),
    '## Assumptions',
    ...reportList(result.assumptions, ({ claim, rating, evidence }, index) => [
      `### Assumption ${index + 1}`, field('Claim', claim), field('Rating', rating),
      ...evidenceList('Evidence', evidence),
    ].join('\n\n')),
    '## Pre-mortem',
    ...reportList(result.pre_mortem, ({ scenario, early_check: check }, index) => [
      `### Scenario ${index + 1}`, quote(scenario), field('Early check kind', check.kind),
      field('Early check target', check.target), ...evidenceList('Early check evidence', check.evidence),
    ].join('\n\n')),
    '## Confidence',
    quote(result.confidence),
    '## Independent checks',
    ...reportList(result.independent_checks, ({ check, evidence }, index) => [
      `### Check ${index + 1}`, quote(check), ...evidenceList('Evidence', evidence),
    ].join('\n\n')),
    '## Already decided',
    ...decisionSection(result, allowMissingAlreadyDecided),
  ].join('\n\n') + '\n';
}
