/** Labels a report made from saved bytes so it cannot be confused with a verdict-time report. */
import { parseJsonBytes } from '../json-file.mjs';
import { hasAlreadyDecidedShape } from '../meta/already-decided.mjs';
import { isReportSha256, renderReadOnlyReport, sha256Of } from '../meta/report-publication.mjs';
import { codeSpan } from './report-markdown.mjs';

export function renderReconstructedReport({ run, name, bytes, meta }) {
  const hasDigest = Object.hasOwn(meta, 'answer_sha256');
  const digest = sha256Of(bytes);
  if (hasDigest && !isReportSha256(meta.answer_sha256)) {
    throw new Error('meta.json has an invalid answer_sha256.');
  }
  if (hasDigest && digest !== meta.answer_sha256) {
    throw new Error(`${name} no longer matches meta.json#answer_sha256.`);
  }

  const { agent, phase } = meta;
  const result = parseJsonBytes(name, bytes);
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new TypeError(`${name} must contain a structured answer.`);
  }
  const advisor = agent === 'codex-advisor';
  if (advisor && Object.hasOwn(result, 'already_decided') && !hasAlreadyDecidedShape(result.already_decided)) {
    throw new TypeError(`${name} has a malformed already_decided field.`);
  }

  const body = renderReadOnlyReport({ run, agent, result, allowMissingAlreadyDecided: true });
  const role = advisor ? `${agent}/${phase}` : agent;
  const evidence = hasDigest
    ? 'The source matches the digest recorded with the verdict.'
    : 'No answer digest was recorded with the verdict, so the source is unverified.';
  return [
    '# Reconstructed later, unattested',
    '',
    '> This Markdown was rendered after the run from its saved answer. It was not attested at verdict time.',
    '>',
    `> Run ${codeSpan(run)} · Role ${codeSpan(role)}`,
    '>',
    `> Source ${codeSpan(name)} · SHA-256 ${codeSpan(digest)}`,
    '>',
    `> ${evidence}`,
    '',
    body,
  ].join('\n');
}
