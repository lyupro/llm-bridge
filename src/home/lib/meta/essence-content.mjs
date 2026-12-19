/** Projects the recorded role schemas into ordered essence fields and budget groups. */
import { SCHEMAS } from '../runner/schemas.mjs';

// The review schema owns the severities and lists them from the most severe.
const SEVERITY_ORDER = SCHEMAS['codex-review'].properties.findings.items.properties.severity.enum;

const list = (value) => Array.isArray(value) ? value : [];
const atom = (label, anchor, kind = label) => ({ label, anchor, kind });
const prose = (label, text, kind = label, anchor, textLabel) => ({ label, anchor, text, kind, textLabel });
const block = (rows, priority = 1, reserveEvidence = false) => ({ rows, priority, reserveEvidence });
const evidence = (label, values) => list(values).map((value) => atom(label, value, 'evidence'));

function location({ file, line_start, line_end }) {
  if (typeof file !== 'string' || !Number.isInteger(line_start)) return undefined;
  return `${file}:${line_start}${Number.isInteger(line_end) && line_end !== line_start ? `-${line_end}` : ''}`;
}

function advice(result, arbiter) {
  const { recommendation, rejected, strongest_counterargument, pre_mortem } = result;
  const ids = arbiter
    ? list(recommendation?.option_ids).map((id) => atom('recommendation.option_ids', id))
    : [atom('recommendation.option_id', recommendation?.option_id)];
  return [
    block(ids, 0),
    block([prose('recommendation.text', recommendation?.text)]),
    ...list(rejected).map(({ option_id, cost }) => block([
      prose('rejected.option_id', cost, 'rejected', option_id, 'cost'),
    ])),
    block([prose('strongest_counterargument', strongest_counterargument)]),
    block(arbiter
      ? list(result.residual_gaps).map(({ option_id, gap }) => prose('residual_gaps.option_id', gap, 'residual_gaps', option_id, 'gap'))
      : list(result.open_questions).map((question) => prose('open_questions', question)), 2),
    ...list(pre_mortem).map(({ scenario, early_check }) => block([
      prose('pre_mortem.scenario', scenario, 'pre_mortem'),
      ...(arbiter ? [prose('pre_mortem.early_check', early_check, 'pre_mortem')] : [
        atom('pre_mortem.early_check.kind', early_check?.kind, 'pre_mortem'),
        atom('pre_mortem.early_check.target', early_check?.target, 'pre_mortem'),
        ...evidence('pre_mortem.early_check.evidence', list(early_check?.evidence).map(location)),
      ]),
    ], 2)),
  ];
}

function scope(result) {
  return [
    block([atom('sufficient', result.sufficient)], 0),
    block(list(result.missing_paths).map((file) => atom('missing_paths', file))),
    ...list(result.predicted_risks).map(({ id, risk }) => block([prose('predicted_risks.id', risk, 'predicted_risks', id, 'risk')])),
  ];
}

function scout(result, questions) {
  const answers = new Map();
  for (const entry of list(result.answers)) {
    // Historical answers may differ from the recorded order in case as well as position.
    const key = entry.question_id?.trim().toUpperCase();
    if (key && !answers.has(key)) answers.set(key, entry);
  }
  const ids = questions.length ? questions.map(({ id }) => id) : [...answers.values()].map(({ question_id }) => question_id);
  return [
    block([prose('answer', result.answer)]),
    ...ids.flatMap((id) => {
      const entry = answers.get(id.trim().toUpperCase());
      const answer = typeof entry?.answer === 'string' ? entry.answer : '';
      const [first, ...rest] = answer.split(/\r\n|[\r\n]/);
      // Only a lead explicitly marked by the scout is presented as a conclusion.
      const lead = /^(Conclusion|Uncertain):\s*(\S.*)$/iu.exec(first);
      const excerpt = lead
        ? prose(`answer (${lead[1].toLowerCase()})`, lead[2], 'answers')
        : prose('answer (excerpt)', answer || '[answer not recorded]', 'answers');
      return [
        block([atom('question_id', id, 'questions')], 0),
        block([excerpt, ...evidence('evidence', entry?.evidence)], 1, true),
        ...(lead ? [block([prose('answer (reasoning)', rest.join('\n'), 'reasoning')], 2)] : []),
      ];
    }),
    block(list(result.unknowns).map((value) => prose('unknowns', value))),
  ];
}

function review(result) {
  const findings = [...list(result.findings)].sort((a, b) =>
    SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
  return [
    block([atom('verdict', result.verdict)], 0),
    block(findings.map((item) => ({
      ...prose('findings.severity', item.title, 'findings', `${item.severity} — ${location(item) ?? '[no location]'}`, 'title'),
      // Keep later locations visible when a finding has an unusually large title (OW-143 D2).
      excerptBytes: 240,
    }))),
    block([
      prose('summary', result.summary),
      ...list(result.next_steps).map((value) => prose('next_steps', value)),
    ], 2),
    block(findings.flatMap((item) => [
      prose('findings.body', item.body, 'finding details', location(item)),
      atom('findings.confidence', item.confidence, 'finding details'),
      prose('findings.recommendation', item.recommendation, 'finding details', location(item)),
    ]), 3),
  ];
}

function build(result) {
  return [
    block([atom('outcome', result.outcome)], 0),
    block([prose('summary', result.summary)]),
    block([atom('verify_command', result.verify_command), atom('verify_passed', result.verify_passed)]),
    block(list(result.leftovers).map((value) => prose('leftovers', value)), 2),
  ];
}

export function essenceContent(meta, answer, questions) {
  if (!answer) return [];
  switch (meta.agent) {
    case 'codex-arbiter': return advice(answer, true);
    case 'codex-advisor': return meta.phase === 'scope' ? scope(answer) : advice(answer, false);
    case 'codex-scout': return scout(answer, questions);
    case 'codex-review': return review(answer);
    case 'codex-build': return build(answer);
    default: throw new Error('The recorded role does not support report essence.');
  }
}
