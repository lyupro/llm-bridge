/** Renders the validated OW-097 arbitration as deterministic Markdown. */
import { isGitCommitId } from '../git-commit-id.mjs';
import { collectReportProbes, renderProbeSection } from './arbiter-probes-report.mjs';
import { codeSpan, field, integer, lf, quote } from './report-markdown.mjs';

function yesNo(value) {
  if (typeof value !== 'boolean') throw new TypeError('Expected a report flag to be a boolean.');
  return value ? 'yes' : 'no';
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function renderArbiterReport({ run, revision, task, evidence, result, receipts }, probeSection) {
  if (typeof run !== 'string' || !run.trim() || /[\r\n]/.test(run)) {
    throw new TypeError('Expected run to be a non-empty run folder name.');
  }
  // Lowercase for validation to keep accepting uppercase revisions while rendering their original casing.
  if (revision !== null && (typeof revision !== 'string' || !isGitCommitId(revision.toLowerCase()))) {
    throw new TypeError('Expected revision to be a 40- or 64-hex commit id or null.');
  }
  if (!isRecord(task) || !isRecord(result) || !Array.isArray(evidence) || !Array.isArray(receipts)) {
    throw new TypeError('Expected task and result objects and evidence and receipts arrays.');
  }

  const probes = probeSection ?? renderProbeSection(collectReportProbes(result.probes, receipts));
  const snapshots = new Map(evidence.map(({ run: priorRun, result_sha256: sha }) =>
    [codeSpan(priorRun), codeSpan(sha)]));
  const { option_ids: optionIds, text, mix_rationale: mixRationale } = result.recommendation;

  return [
    '# Arbiter report',
    [
      `- Run: ${codeSpan(run)}`,
      `- Source revision: ${revision === null ? 'not recorded' : codeSpan(revision)}`,
      `- Trigger: ${codeSpan(task.trigger)}`,
      `- Orchestrator position: ${codeSpan(task.position.option)}`,
    ].join('\n'),
    '## Question',
    quote(task.question),
    '## Options',
    ...task.options.map(({ id, description }) =>
      `- ${codeSpan(id)}\n\n${quote(description, '  ')}`),
    '## Orchestrator position',
    `Option: ${codeSpan(task.position.option)}`,
    quote(task.position.rationale),
    '## Recommendation',
    `Recommended: ${optionIds.map(codeSpan).join(', ')}`,
    quote(text),
    ...(lf(mixRationale).length ? [field('Mix rationale:', mixRationale)] : []),
    '## Rejected options',
    ...result.rejected.map(({ option_id: id, cost }) =>
      `- ${codeSpan(id)}\n\n${quote(cost, '  ')}`),
    '## Residual gaps',
    ...result.residual_gaps.map(({ option_id: id, gap }) =>
      `- ${codeSpan(id)}\n\n${quote(gap, '  ')}`),
    '## Strongest counterargument',
    quote(result.strongest_counterargument),
    '## Pre-mortem',
    ...result.pre_mortem.map(({ scenario, early_check: earlyCheck }, index) =>
      [`${index + 1}. Scenario:`, quote(scenario, '   '), '   Early check:', quote(earlyCheck, '   ')].join('\n\n')),
    '## Prior advice review',
    ...result.prior_advice_review.map(({ run: priorRun, stance, note }) => {
      const runSpan = codeSpan(priorRun);
      const sha = snapshots.get(runSpan);
      if (sha === undefined) throw new TypeError('Expected a matching prior advice snapshot.');
      return `- ${runSpan} — stance ${codeSpan(stance)}, result SHA-256 ${sha}\n\n${quote(note, '  ')}`;
    }),
    '## Checks',
    ...result.checks.map(({ claim, verified, evidence: locations }) => {
      const citations = locations.map(({ file, line_start: start, line_end: end }) =>
        codeSpan(`${lf(file)}:${integer(start)}-${integer(end)}`));
      return [
        `- Verified: ${yesNo(verified)}`,
        quote(claim, '  '),
        `  Evidence: ${citations.join(', ') || 'none'}`,
      ].join('\n\n');
    }),
    '## Probes',
    ...probes,
  ].join('\n\n') + '\n';
}
