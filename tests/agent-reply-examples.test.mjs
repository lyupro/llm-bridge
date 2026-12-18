/** OW-098 D8 requires the whole installed reply example to match runner output. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { encodeSnapshot } from '../src/home/lib/meta/snapshot-format.mjs';
import { ORDER_AGENTS } from '../src/home/lib/order-schema.mjs';
import { renderAttachExample, REPLY_EXAMPLES } from '../src/home/lib/reply-example.mjs';
import { collect, renderReply } from '../src/home/lib/write-meta.mjs';
import { installedExample, promptSource } from './agent-reply-examples-fixtures.mjs';
import { validAdvice, validScope } from './meta/advisor-fixtures.mjs';
import { buildResult, COMPLETED_COMMAND, makeRun } from './meta/test-fixtures.mjs';

const profile = { model: '<model>', effort: 'medium', effort_source: 'request' };
const successfulEvents = [{ type: 'thread.started', thread_id: 'fixture' }, COMPLETED_COMMAND];

async function expectedExample(agent, runDir, { archived = false } = {}) {
  const { meta, reply: collectedReply } = await collect(runDir, agent, 0);
  assert.equal(meta.status, 'OK', `${agent} fixture must represent a successful run\n${collectedReply}`);
  const replyMeta = { ...meta, profile };
  if (archived) {
    // OW-142 D2 keeps the shipped advisor and review examples valid for archived replies.
    // New replies in those roles link the verified Markdown.
    assert.match(replyMeta.report_sha256, /^[a-f0-9]{64}$/);
    assert.ok(collectedReply.includes(`Report: ${path.join(runDir, 'report.md')} · Log: `));
    delete replyMeta.report_sha256;
  }
  const exampleDir = REPLY_EXAMPLES[agent].runDir;
  const reply = renderReply(runDir, agent, replyMeta)
    .replaceAll(runDir + path.sep, () => `${exampleDir}\\`)
    .replaceAll(runDir, () => exampleDir);
  return `${renderAttachExample(agent)}\n${reply}`;
}

function assertExample(file, actual, expected) {
  const actualLines = actual.split('\n');
  const expectedLines = expected.replaceAll('\r\n', '\n').split('\n');
  for (let i = 0; i < Math.max(actualLines.length, expectedLines.length); i++) {
    assert.equal(actualLines[i], expectedLines[i],
      `${file} line ${i + 1}: expected ${JSON.stringify(expectedLines[i])}, got ${JSON.stringify(actualLines[i])}`);
  }
}

function buildRun() {
  const changes = [
    { file: 'src/net/fetch.ts', what: 'Added retry', why: 'Retry transient failures' },
    { file: 'src/net/fetch.test.ts', what: 'Added a timeout test', why: 'Cover the timeout behavior' },
  ];
  return makeRun({
    result: buildResult(changes, { summary: 'Added retry to the fetch helper and a timeout test' }),
    events: successfulEvents,
    before: encodeSnapshot([]),
    after: encodeSnapshot(changes.map(({ file }) => ({ path: file, state: '1\t0' }))),
  });
}

test('codex-build Correct block matches runner output', async () => {
  const file = 'src/claude/agents/codex-build.md';
  assertExample(file, installedExample(file), await expectedExample('codex-build', buildRun()));
});

test('codex-advisor Correct block matches runner output', async () => {
  const file = 'src/claude/agents/codex-advisor.md';
  const advice = validAdvice();
  const scope = validScope();
  const risk = 'the boundary may be wrong if a second consumer needs synchronous access';
  const result = {
    ...advice,
    recommendation: { option_id: 'service-boundary', text: 'the interface keeps ownership local' },
    already_decided: { status: 'not-checked', address: null },
    rejected: [{ option_id: 'shared-kernel', cost: 'every consumer now pays for cross-domain coupling' }],
    strongest_counterargument: 'a shared contract could reduce duplicated validation',
    risk_outcomes: [{ ...advice.risk_outcomes[0], note: risk }],
    open_questions: [],
    confidence: 'medium',
  };
  const runDir = makeRun({ result, events: successfulEvents });
  fs.mkdirSync(path.join(runDir, 'src'));
  fs.writeFileSync(path.join(runDir, 'src', 'entry.mjs'), [
    'export function fetchForConsumer(service, id) {',
    '  return service.fetch(id);',
    '}\n',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({ phase: 'advise', repo: runDir }), 'utf8');
  fs.writeFileSync(path.join(runDir, 'advisor-task.json'), JSON.stringify({
    options: [
      { id: 'service-boundary', description: 'Keep ownership local to the service.' },
      { id: 'shared-kernel', description: 'Move the contract into a shared kernel.' },
    ],
    paths: ['src/entry.mjs'],
    scope: { ...scope, predicted_risks: [{ ...scope.predicted_risks[0], risk }] },
  }), 'utf8');
  const expected = await expectedExample('codex-advisor', runDir, { archived: true });
  assertExample(file, installedExample(file), expected);
});

test('codex-arbiter Correct block matches runner output', async () => {
  const file = 'src/claude/agents/codex-arbiter.md';
  const result = {
    recommendation: { option_ids: ['keep'], mix_rationale: '', text: 'Keep the existing boundary.' },
    rejected: [
      { option_id: 'split', cost: 'Requires migrating callers.' },
      { option_id: 'replace', cost: 'Requires rewriting the adapter.' },
    ],
    residual_gaps: [
      { option_id: 'keep', gap: 'Compatibility still needs a live check.' },
      { option_id: 'split', gap: 'The migration effort is unmeasured.' },
      { option_id: 'replace', gap: 'The replacement needs a migration plan.' },
    ],
    strongest_counterargument: 'The existing boundary is harder to extend.',
    pre_mortem: [{ scenario: 'A caller breaks.', early_check: 'Run the compatibility tests.' }],
    prior_advice_review: [],
    checks: [
      { claim: 'The adapter has two callers.', verified: true, evidence: [] },
      { claim: 'All callers support the new contract.', verified: false, evidence: [] },
    ],
    probes: [],
  };
  const runDir = makeRun({ result, events: successfulEvents });
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({
    repo: runDir,
    source_revision: 'a'.repeat(40),
    stdio_drained: true,
    stop: { receipts: { lines: successfulEvents.length } },
  }), 'utf8');
  fs.writeFileSync(path.join(runDir, 'arbiter-input.json'), JSON.stringify({
    version: 1,
    task: {
      question: 'How should we set the storage boundary?',
      trigger: 'irreversible',
      options: [
        { id: 'keep', description: 'Keep the existing boundary.' },
        { id: 'split', description: 'Split the storage adapter.' },
        { id: 'replace', description: 'Replace the storage adapter.' },
      ],
      paths: [],
      position: { option: 'keep', rationale: 'Preserve compatibility with existing callers.' },
    },
    evidence: [],
  }), 'utf8');
  assertExample(file, installedExample(file), await expectedExample('codex-arbiter', runDir));
});

test('codex-review Correct block matches runner output', async () => {
  const file = 'src/claude/agents/codex-review.md';
  const details = {
    file: 'src/api/auth.ts', line_start: 88, line_end: 89, title: 'The promise is not awaited, and the error is lost',
    body: 'The handler returns before the promise settles.', confidence: 'high', recommendation: 'Await the promise.',
  };
  const result = {
    verdict: 'needs-attention',
    summary: 'The authentication handler needs attention.',
    findings: ['high', 'medium', 'medium', 'low', 'low', 'low'].map((severity) => ({ ...details, severity })),
    next_steps: [],
  };
  const runDir = makeRun({ result, file: 'review.json', events: successfulEvents });
  assertExample(file, installedExample(file), await expectedExample('codex-review', runDir, { archived: true }));
});

test('codex-scout Correct block matches runner output', async () => {
  const file = 'src/claude/agents/codex-scout.md';
  const result = {
    // The scout runner requires substantive analysis and prints a shortened answer.
    answer: [
      'The settings.json hook loads twice, once from the plugin and once from the local config.',
      'Both registration paths call the same loader at application startup.',
      'The duplicate registration is visible in the startup trace, which records the plugin calling the loader before the local configuration calls it again.',
    ].join('\n\n'),
    findings: [{ fact: 'duplicate loader', where: 'src/home/hooks/loader.ts:42' }],
    unknowns: ['why the second load is needed'],
    report_markdown: '# Duplicate hook registration\n\nThe startup trace records two loads.',
  };
  const runDir = makeRun({ result, events: successfulEvents });
  assertExample(file, installedExample(file), await expectedExample('codex-scout', runDir));
});

test('every order agent has a named Correct block comparison', () => {
  const source = fs.readFileSync(new URL(import.meta.url), 'utf8');
  for (const agent of ORDER_AGENTS) {
    assert.ok(source.includes(`\ntest('${agent} Correct block matches runner output',`),
      `${agent} must have a named Correct block comparison`);
  }
});

test('the comparison detects a missing codex-build Model row', async () => {
  const file = 'src/claude/agents/codex-build.md';
  const source = promptSource(file).replace(/^Model: <model> at medium effort \(request\)\r?\n/m, '');
  const expected = await expectedExample('codex-build', buildRun());
  assert.throws(() => assertExample(file, installedExample(file, source), expected), {
    name: 'AssertionError',
    message: /codex-build\.md line \d+: expected "Model: <model> at medium effort \(request\)", got "Report:/,
  });
});
