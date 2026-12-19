/** Renders bound arbiter probes as raw blocks or as the verdict report's probe section. */
import { safeSlice } from '../meta/paths.mjs';
import { codeSpan, field, integer, lf } from './report-markdown.mjs';

export const PROBES_FILE = 'probes.md';

// OW-143 D2 makes the report itself attest to the companion exported alongside it.
function probeReference(sha256) {
  return `Raw probes: ${codeSpan(PROBES_FILE)} in the run folder, SHA-256 ${sha256}. Export places it beside the report as ${codeSpan('<report name>.probes.md')}.`;
}

export function collectReportProbes(probes, receipts) {
  if (!Array.isArray(probes)) throw new TypeError('Expected result.probes to be an array.');
  const remaining = new Map();
  for (const receipt of receipts) {
    const tag = receipt?.probe_tag;
    if (typeof tag !== 'string') throw new TypeError('Expected a receipt with a probe_tag string.');
    if (remaining.has(tag)) throw new TypeError(`Duplicate receipt for probe ${tag}.`);
    remaining.set(tag, receipt);
  }

  // OW-138 keeps the finding and both views of its execution evidence on the same binding.
  const bound = probes.map(({ probe_tag: tag, purpose, finding }) => {
    const receipt = remaining.get(tag);
    if (!remaining.delete(tag)) throw new TypeError(`Missing receipt for probe ${tag}.`);
    const { status, output_truncated: truncated } = receipt;
    if ((status !== 'completed' && status !== 'failed') || typeof truncated !== 'boolean') {
      throw new TypeError('Expected a terminal receipt status and an output_truncated boolean.');
    }
    return { tag, purpose, finding, receipt };
  });
  if (remaining.size) throw new TypeError(`Receipt has no matching probe: ${remaining.keys().next().value}.`);
  return bound;
}

function fenced(text) {
  const content = lf(text);
  let length = 3;
  for (const match of content.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const fence = '`'.repeat(length);
  const separator = content && !content.endsWith('\n') ? '\n' : '';
  return `${fence}\n${content}${separator}${fence}`;
}

function renderProbeBlock({ tag, purpose, finding, receipt }) {
  const { status, output_truncated: truncated, succeeded } = receipt;
  if (typeof succeeded !== 'boolean') throw new TypeError('Expected a report flag to be a boolean.');
  return [
    `### Probe ${codeSpan(tag)}`,
    field('Purpose:', purpose),
    field('Finding:', finding),
    `Receipt: item ${codeSpan(receipt.item_id)}, event ${integer(receipt.event_index)}, ` +
      `status ${codeSpan(status)}, exit code ${integer(receipt.exit_code)}, succeeded: ${succeeded ? 'yes' : 'no'}.`,
    `Command:\n\n${fenced(receipt.command)}`,
    `Output excerpt (${integer(receipt.output_bytes)} bytes in full${truncated ? ', truncated' : ''}):` +
      `\n\n${fenced(receipt.output_excerpt)}`,
  ].join('\n\n');
}

export function renderArbiterProbesReport(run, probes) {
  return [`# Arbiter probes for ${codeSpan(run)}`, ...probes.map(renderProbeBlock)].join('\n\n') + '\n';
}

function renderProbeSummary({ tag, finding, receipt }) {
  // OW-143 D2 bounds the row. In 373 recorded probes the longest finding had 373 characters, so 400 keeps them whole.
  const singleLine = lf(finding).replace(/\s+/g, ' ').trim();
  const limit = 400;
  const excerpt = singleLine.length > limit ? `${safeSlice(singleLine, limit - 1)}…` : singleLine;
  return `- ${codeSpan(tag)} — ${codeSpan(excerpt)}; status ${codeSpan(receipt.status)}, ` +
    `exit code ${integer(receipt.exit_code)}${receipt.output_truncated ? ', output truncated' : ''}.`;
}

export function renderProbeSection(probes, publication) {
  if (!probes.length) return ['No probes were run.'];
  if (publication?.ok) return [probeReference(publication.sha256), probes.map(renderProbeSummary).join('\n')];
  const blocks = probes.map(renderProbeBlock);
  if (publication) blocks.unshift(`The separate ${codeSpan(PROBES_FILE)} file was not published (${publication.stage} failed).`);
  return blocks;
}
