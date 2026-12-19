/** Pins the essence field order, byte ceiling and omission accounting across role schemas. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ESSENCE_LIMIT, renderEssence } from '../../src/home/lib/meta/essence.mjs';
import { validAdvice } from './advisor-fixtures.mjs';

const reportPath = '/recorded run/report.md';
const multilingual = 'Проверка 🧪 решения с доказательствами ';

function render(role, answer, { phase = 'default', questions, ...extra } = {}) {
  const output = renderEssence({
    meta: { agent: `codex-${role}`, phase, status: 'OK' }, answer, questions, reportPath, ...extra,
  });
  assert.ok(Buffer.byteLength(`${output}\n`, 'utf8') <= ESSENCE_LIMIT);
  assert.doesNotMatch(output, /\ufffd|[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/u);
  return output;
}

function inOrder(output, ...values) {
  let start = 0;
  for (const value of values) {
    const index = output.indexOf(value, start);
    assert.ok(index >= start, `Missing or out of order: ${value}\n${output}`);
    start = index + value.length;
  }
}

test('arbiter shows every selected and rejected option, then the counterargument and gaps', () => {
  const output = render('arbiter', {
    recommendation: { option_ids: ['alpha', 'beta'], text: 'Use both.' },
    rejected: [{ option_id: 'gamma', cost: 'It increases latency.' }, { option_id: 'delta', cost: 'It duplicates records.' }],
    strongest_counterargument: 'This needs two switches.',
    residual_gaps: [{ option_id: 'alpha', gap: 'No parity check.' }],
    pre_mortem: [{ scenario: 'State drifts.', early_check: 'Repeat the fixture.' }],
  });
  inOrder(output, 'Verdict: OK', 'Essence, not the full report',
    'recommendation.option_ids: alpha', 'recommendation.option_ids: beta', 'recommendation.text: Use both.',
    'rejected.option_id: gamma | cost: It increases latency.', 'rejected.option_id: delta | cost: It duplicates records.',
    'strongest_counterargument: This needs two switches.', 'residual_gaps.option_id: alpha | gap: No parity check.',
    'pre_mortem.scenario: State drifts.', 'pre_mortem.early_check: Repeat the fixture.', reportPath);
  assert.doesNotMatch(output, /Omitted:/);
});

test('advisor advise shows its own option and pre-mortem fields', () => {
  const output = render('advisor', validAdvice(), { phase: 'advise' });
  inOrder(output, 'Phase: advise', 'recommendation.option_id: keep',
    'recommendation.text: Keep the current boundary.', 'rejected.option_id:', 'strongest_counterargument:',
    'open_questions:', 'pre_mortem.scenario:', 'pre_mortem.early_check.kind:', 'pre_mortem.early_check.target:', reportPath);
  assert.doesNotMatch(output, /Omitted:/);
});

test('advisor scope shows the recorded boolean, missing path and predicted risks', () => {
  const output = render('advisor', {
    sufficient: false, missing_paths: ['src/window module.mjs'],
    predicted_risks: [{ id: 'r1', risk: 'Entry point is unclear.' }],
  }, { phase: 'scope' });
  inOrder(output, 'Phase: scope', 'sufficient: false', 'missing_paths: src/window module.mjs',
    'predicted_risks.id: r1 | risk: Entry point is unclear.', reportPath);
  assert.doesNotMatch(output, /Omitted:/);
});

test('build shows the declared outcome, verification and leftovers', () => {
  const output = render('build', {
    outcome: 'done', summary: 'The new mode is available.',
    verify_command: 'npm test -- "tests/a b.test.mjs"', verify_passed: false,
    leftovers: ['Confirm the behavior in a fresh account.'],
  });
  inOrder(output, 'Verdict: OK', 'outcome: done', 'summary: The new mode is available.',
    'verify_command: npm test -- "tests/a b.test.mjs"', 'verify_passed: false',
    'leftovers: Confirm the behavior in a fresh account.', reportPath);
  assert.doesNotMatch(output, /Omitted:/);
});

test('a long non-OK reason leaves space for the recorded answer or refusal', () => {
  const meta = { status: 'FAIL', agent: 'codex-build', phase: 'default', reason: multilingual.repeat(500) };
  const output = render('build', { outcome: 'fail', summary: 'The worker reported a blocker.' }, { meta });
  inOrder(output, 'Verdict: FAIL', 'reason: Проверка', ' …', 'outcome: fail',
    'summary: The worker reported a blocker.', 'Omitted: shortened prose=1.', reportPath);
  const refusal = render('build', null, { meta, problem: 'result.json is missing.' });
  inOrder(refusal, 'Verdict: FAIL', 'reason: Проверка', ' …', 'Essence refused: result.json is missing.', reportPath);
});

test('the byte budget includes the final newline at exactly 8192 UTF-8 bytes', () => {
  const blueprint = render('build', { summary: '🧪' });
  const fill = ESSENCE_LIMIT - Buffer.byteLength(`${blueprint}\n`, 'utf8');
  const summary = `🧪${' x'.repeat(Math.floor(fill / 2))}${'x'.repeat(fill % 2)}`;
  const output = render('build', { summary });
  assert.equal(Buffer.byteLength(`${output}\n`, 'utf8'), 8192);
  assert.doesNotMatch(output, /Omitted:/);
  assert.ok(output.includes(summary));
  assert.match(render('build', { summary: `${summary} x` }), /Omitted: shortened prose=1\./);
});

test('scout shares space among seven ordered questions and never cuts an evidence address', () => {
  const questions = Array.from({ length: 7 }, (_, index) => ({ id: `Q${index + 1}` }));
  const answers = [...questions].reverse().map(({ id }) => ({
    question_id: id,
    answer: `${id === 'Q1' ? '' : id === 'Q7' ? 'Uncertain: ' : 'Conclusion: '}${id} ${multilingual.repeat(300)}`,
    evidence: [`src/window ${id}.mjs:12-19`, `https://${id.toLowerCase()}.example/${'путь🧪'.repeat(2000)}`],
  }));
  const output = render('scout', { answer: 'Overall decision.', answers, unknowns: ['Retry interval.'] }, { questions });
  assert.deepEqual([...output.matchAll(/^question_id: (Q\d+)$/gm)].map((match) => match[1]), questions.map(({ id }) => id));
  assert.match(output, /answer \(excerpt\): Q1 Проверка/u);
  assert.match(output, /answer \(conclusion\): Q2 Проверка/u);
  assert.match(output, /answer \(uncertain\): Q7 Проверка/u);
  for (const { id } of questions) {
    const line = output.split('\n').find((row) => row.includes(`): ${id} Проверка`));
    assert.ok(line.endsWith(' …'), line);
    assert.ok(line.slice(line.indexOf(`${id} `) + id.length + 1, -2).split(' ').every((word) => multilingual.includes(`${word} `)));
    assert.ok(output.split('\n').includes(`evidence: src/window ${id}.mjs:12-19`));
  }
  assert.doesNotMatch(output, /https:\/\/q\d\.example/u);
  inOrder(output, 'answer: Overall decision.', 'question_id: Q1', 'question_id: Q7', 'evidence: src/window Q7.mjs:12-19',
    'unknowns: Retry interval.', 'Omitted: shortened prose=7, evidence=7.', reportPath);
});

function finding(index, severity) {
  return {
    severity, title: `Finding ${index}`, file: `src/module ${index}.mjs`, line_start: index + 1, line_end: index + 2,
    body: 'A controlled value crosses the branch.', confidence: 'high', recommendation: 'Add a guard.',
  };
}

test('short review includes finding locations in severity order followed by the remaining fields', () => {
  const output = render('review', {
    verdict: 'needs-attention', summary: 'Two findings.', findings: [finding(0, 'low'), finding(1, 'high')],
    next_steps: ['Review the guard.'],
  });
  inOrder(output, 'verdict: needs-attention', 'findings.severity: high — src/module 1.mjs:2-3',
    'findings.severity: low — src/module 0.mjs:1-2', 'summary: Two findings.',
    'next_steps: Review the guard.', 'findings.body:', 'findings.confidence:', 'findings.recommendation:', reportPath);
  assert.doesNotMatch(output, /Omitted:/);
});

test('hundreds of findings keep complete file and line addresses and account for hidden findings', () => {
  const oversized = { ...finding(600, 'critical'), file: `src/${'名🧪'.repeat(3000)}.mjs` };
  const findings = [oversized, ...Array.from({ length: 500 }, (_, index) => finding(index, index % 2 ? 'critical' : 'low'))];
  const output = render('review', { verdict: 'needs-attention', summary: 'Many findings.', findings, next_steps: [] });
  const shown = [...output.matchAll(/^findings\.severity: (critical|low) — (src\/module (\d+)\.mjs:\d+-\d+) \| title: /gm)];
  assert.ok(shown.length > 10);
  assert.deepEqual(shown.map((m) => m[1]), shown.map((m) => m[1]).sort());
  for (const [, severity, address, index] of shown) {
    const item = findings[Number(index) + 1];
    assert.equal(address, `${item.file}:${item.line_start}-${item.line_end}`);
    assert.equal(severity, item.severity);
  }
  assert.ok(output.includes(`findings=${findings.length - shown.length}`));
  assert.doesNotMatch(output, /src\/名/u);
  inOrder(output, 'verdict: needs-attention', 'findings.severity: critical', 'Omitted:', reportPath);
});

test('oversized identifiers, quoted paths and terminal controls are never partially emitted', () => {
  const pathLike = `"src/with spaces/${multilingual.repeat(500)}file.mjs"`;
  const output = render('advisor', {
    sufficient: false,
    missing_paths: [`src/${'x'.repeat(10000)}.mjs`, 'src/my file.mjs'],
    predicted_risks: [
      { id: 'r1', risk: `Check ${pathLike} first. \u001b[0m\u202e` },
      { id: 'r2', risk: 'Inspect the other branch.\u0000' },
    ],
  }, { phase: 'scope' });
  inOrder(output, 'missing_paths: src/my file.mjs', 'predicted_risks.id: r1 | risk: Check …',
    'predicted_risks.id: r2 | risk: Inspect the other branch.\\u{0}', 'missing_paths=1', reportPath);
  assert.doesNotMatch(output, /src\/with spaces|src\/x/u);
});

test('the renderer accounts for an impossible locator and a long diagnostic within the same ceiling', () => {
  const output = render('scout', null, {
    reportPath: `/${'🧪'.repeat(3000)}/report.md`, problem: multilingual.repeat(500),
  });
  inOrder(output, 'Essence refused: Проверка', 'Omitted:', 'report path=1', 'Detailed report: [path omitted to fit the output limit]');
  assert.doesNotMatch(output, /\/🧪/u);
});
