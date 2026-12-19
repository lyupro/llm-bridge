/** Plan_80 A5: pin collect's public replies before adding diagnostic-only stop rows. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS, collect } from '../../src/home/lib/write-meta.mjs';
import { encodeSnapshot } from '../../src/home/lib/meta/snapshot-format.mjs';
import { buildResult, COMPLETED_COMMAND, makeRun } from './test-fixtures.mjs';

const events = [{ type: 'thread.started', thread_id: 'reply-snapshot' }, COMPLETED_COMMAND];
const scoutAnswer = 'The reply points the operator at the structured read command so the run can be inspected '
  + 'without guessing artifact paths. The command reads the retained events and diagnostic output, '
  + 'and the same link remains available after a successful scout has explained the requested code.';

async function snapshot(agent, options, exit, expectedStatus, expected) {
  const dir = makeRun({ args: ['exec', '--json'], events, ...options });
  if (options.advisorPhase) {
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ state: 'running', repo: dir, phase: options.advisorPhase }));
    fs.writeFileSync(path.join(dir, 'advisor-task.json'), JSON.stringify({
      options: [{ id: 'A' }, { id: 'B' }], paths: [],
      ...(options.advisorPhase === 'advise' ? { scope: { predicted_risks: [], missing_paths: [] } } : {}),
    }));
  }
  const { meta, reply } = await collect(dir, agent, exit);
  assert.equal(meta.status, expectedStatus);
  // Only the temporary run path varies; preserve every other byte, including artifact sizes.
  const normalized = reply.replaceAll(dir, '<run>').replaceAll(path.join('<run>', 'report.md'), '<run>/report.md')
    .replaceAll(path.join('<run>', 'review.json'), '<run>/review.json')
    .replaceAll(path.join('<run>', 'result.json'), '<run>/result.json');
  assert.equal(normalized, expected);
}

test('OK scout reply snapshot', async () => {
  await snapshot('codex-scout', { result: { answer: scoutAnswer, findings: [], unknowns: [], report_markdown: '# report' } }, 0, 'OK',
    'OK — The reply points the operator at the structured read command so the run can be inspected without guessing artifact paths. The command reads the retained...\n'
    + 'Key finding: no findings listed\n'
    + 'Unresolved: none\n'
    + 'Essence: llm-bridge report essence <run> · Report: <run>/report.md · Log: llm-bridge read <run>');
});

test('OK build reply snapshot', async () => {
  await snapshot('codex-build', { result: buildResult([]) }, 0, 'OK',
    'OK — done\n'
    + 'Files: 0 changed · worktree untouched\n'
    + 'Verification: npm test — pass\n'
    + 'Flags: none\n'
    + 'Essence: llm-bridge report essence <run> · Report: <run>/report.md · Log: llm-bridge read <run>');
});

test('a delivered letter appears on the Environment line, not among the run changed files', async () => {
  const dir = makeRun({ args: ['exec', '--json'], events,
    result: buildResult([{ file: 'src/a.ts', what: 'change', why: 'task' }]) });
  fs.writeFileSync(path.join(dir, 'scope.txt'), 'src/**\n');
  fs.writeFileSync(path.join(dir, 'env.json'), JSON.stringify({ environmentNewFilePaths: ['letters/**'] }));
  fs.writeFileSync(path.join(dir, 'state-before.txt'), encodeSnapshot([]));
  fs.writeFileSync(path.join(dir, 'state-after.txt'), encodeSnapshot([
    { path: 'src/a.ts', state: '1\t0' },
    { path: 'letters/new.md', state: `U\t10:${'a'.repeat(64)}` },
  ]));
  const { meta, reply } = await collect(dir, 'codex-build', 0);
  assert.equal(meta.status, 'OK');
  assert.match(reply, /^Files: 1 changed · src\/a\.ts$/m);
  assert.match(reply, /^Environment: 1 changed outside the run — letters\/new\.md$/m);
});

test('damaged, missing and unreadable snapshots still produce a build reply without throwing', () => {
  const dir = makeRun({ result: buildResult([]) });
  fs.writeFileSync(path.join(dir, 'state-before.txt'), 'not a snapshot\n');
  fs.writeFileSync(path.join(dir, 'state-after.txt'), 'also damaged\n');
  const missing = path.join(dir, 'missing');
  const unreadable = path.join(dir, 'unreadable');
  fs.mkdirSync(path.join(unreadable, 'state-before.txt'), { recursive: true });
  fs.mkdirSync(path.join(unreadable, 'state-after.txt'));
  for (const runDir of [dir, missing, unreadable]) {
    let rows;
    assert.doesNotThrow(() => {
      rows = AGENTS['codex-build'].reply({ runDir, result: buildResult([]), file: (name) => path.join(runDir, name) });
    });
    assert.match(rows.join('\n'), /^Files: 0 changed · worktree untouched$/m);
  }
});

test('OK review reply snapshot', async () => {
  await snapshot('codex-review', { file: 'review.json', result: { verdict: 'approve', findings: [] } }, 0, 'OK',
    'OK — verdict approve\n'
    + 'Findings: critical 0 · high 0 · medium 0 · low 0\n'
    + 'Top: no critical or high findings\n'
    + 'Essence: llm-bridge report essence <run> · Report: <run>/review.json · Log: llm-bridge read <run>\n'
    + 'Report unavailable: the answer is complete. The report file could not be attested and cannot be exported (render: Expected report text to be a string.).');
});

test('OK advisor scope reply snapshot', async () => {
  await snapshot('codex-advisor', { advisorPhase: 'scope', result: {
    sufficient: true, missing_paths: [], taken_on_trust: ['The supplied constraints are complete.'], predicted_risks: [],
  } }, 0, 'OK',
    'OK — scope: sufficient; continue this run with `phase:` advise\n'
    + 'Predicted risks: 0\n'
    + 'Essence: llm-bridge report essence <run> · Report: <run>/result.json · Log: llm-bridge read <run>');
});

test('OK advisor advise reply snapshot', async () => {
  await snapshot('codex-advisor', { advisorPhase: 'advise', result: {
    recommendation: { option_id: 'A', text: 'Keep the stored evidence authoritative.' },
    rejected: [{ option_id: 'B', cost: 'Recomputing evidence can change its meaning.' }],
    strongest_counterargument: 'Stored evidence may be incomplete.', confidence: 'high',
    risk_outcomes: [], open_questions: [], assumptions: [], pre_mortem: [], unlisted_option: 'none',
  } }, 0, 'OK',
    'OK — recommend A: Already decided: legacy result; field absent · Keep the stored evidence authoritative.\n'
    + 'Rejected: B (Recomputing evidence can change its meaning.)\n'
    + 'Counter: Stored evidence may be incomplete.\n'
    + 'Risks: 0 confirmed · 0 refuted · open questions 0 · confidence high\n'
    + 'Essence: llm-bridge report essence <run> · Report: <run>/result.json · Log: llm-bridge read <run>\n'
    + 'Report unavailable: the answer is complete. The report file could not be attested and cannot be exported (render: Expected a report list to be an array.).');
});

test('LIMIT reply snapshot', async () => {
  await snapshot('codex-build', { events: [{ type: 'error', message: 'quota exhausted' }] }, 1, 'LIMIT',
    'LIMIT — ChatGPT quota exhausted, work not completed\n'
    + 'Signal: quota exhausted\n'
    + 'Action: the ChatGPT quota window is spent; do not retry or resume through this bridge, hand the order to the next executor; for a build, check the Worktree row first\n'
    + 'Worktree: no new changes\n'
    + 'Log: llm-bridge read <run>');
});

test('UNAVAILABLE reply snapshot', async () => {
  await snapshot('codex-build', { events: [{ type: 'turn.failed', error: { message:
    'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header' } }] }, 1, 'UNAVAILABLE',
    'UNAVAILABLE — Codex is not available (signed out); hand the task to the next executor, do not retry\n'
    + 'Signal: unexpected status 401 Unauthorized: Missing bearer or basic authentication in header\n'
    + 'Action: Codex is signed out on this host; do not retry this bridge, hand the order to the next executor and ask the operator to run codex login\n'
    + 'Operator check: codex --version; codex login status (sign in with codex login)\n'
    + 'Worktree: no new changes\n'
    + 'Log: llm-bridge read <run>');
});

test('FAIL with a usable result reply snapshot', async () => {
  await snapshot('codex-build', { result: buildResult([], { verify_passed: false }) }, 0, 'FAIL',
    'FAIL — verification “npm test” failed; changes remain in the tree\n'
    + 'Artifacts: events.jsonl 252 B · stderr.log 0 B · result.json filled · exit=0\n'
    + 'Action: the run returned a result that did not pass; read the report and git status before deciding; a repeat of this pass needs your retry: grant, the next pass your continue: grant (llm-bridge guidance order-next)\n'
    + 'Worktree: no new changes\n'
    + 'Essence: llm-bridge report essence <run> · Log: llm-bridge read <run>');
});

test('FAIL without a result reply snapshot', async () => {
  await snapshot('codex-build', { stderr: 'panic: failed before result\n' }, 1, 'FAIL',
    'FAIL — panic: failed before result\n'
    + 'Artifacts: events.jsonl 252 B · stderr.log 28 B · result.json empty or missing · exit=1\n'
    + 'Action: the run left no usable result; read the log and git status before deciding; repeat only through a grant this reply offers or the operator approves, never take over the task yourself (llm-bridge guidance order-next)\n'
    + 'Worktree: no new changes\n'
    + 'Situation: evidence-unknown · silence=unknown · threshold=unconfigured · command=unknown\n'
    + 'Continuation: automatic blocked (recovery-policy-missing, writer-role-not-approved, session-evidence-not-observed, command-evidence-unknown, threshold-unconfigured, process-tree-stop-unverified) · grant blocked (writer-role-not-approved, stop-record-missing, session-evidence-not-observed, process-tree-stop-unverified)\n'
    + 'Treatment: inspect-evidence · diagnostic only, nothing runs it\n'
    + 'Log: llm-bridge read <run>');
});
