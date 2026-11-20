/** OW-098 D8 requires the whole installed reply example to match runner output. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { replacePlaceholders } from '../cli/manifest.mjs';
import { encodeSnapshot } from '../src/home/lib/meta/snapshot-format.mjs';
import { ORDER_AGENTS } from '../src/home/lib/order-schema.mjs';
import { renderAttachExample, REPLY_EXAMPLES } from '../src/home/lib/reply-example.mjs';
import { collect, renderReply } from '../src/home/lib/write-meta.mjs';
import { validAdvice, validScope } from './meta/advisor-fixtures.mjs';
import { buildResult, COMPLETED_COMMAND, makeRun } from './meta/test-fixtures.mjs';

const installationRoot = fileURLToPath(new URL('..', import.meta.url));
const profile = { model: '<model>', effort: 'medium', effort_source: 'request' };
const successfulEvents = [{ type: 'thread.started', thread_id: 'fixture' }, COMPLETED_COMMAND];

function expectedExample(agent, runDir) {
  const { meta, reply: collectedReply } = collect(runDir, agent, 0);
  assert.equal(meta.status, 'OK', `${agent} fixture must represent a successful run\n${collectedReply}`);
  const exampleDir = REPLY_EXAMPLES[agent].runDir;
  const reply = renderReply(runDir, agent, { ...meta, profile })
    .replaceAll(runDir + path.sep, () => `${exampleDir}\\`)
    .replaceAll(runDir, () => exampleDir);
  return `${renderAttachExample(agent)}\n${reply}`;
}

function assertExample(file, source, expected) {
  const rendered = replacePlaceholders(source, installationRoot).replaceAll('\r\n', '\n');
  const sections = rendered.split('\nCorrect (runner output copied exactly):\n');
  assert.equal(sections.length, 2, `${file} must have exactly one Correct marker`);
  const blocks = [...sections[1].matchAll(/^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm)];
  assert.equal(blocks.length, 1, `${file} must have exactly one fenced block after the Correct marker`);

  const actualLines = blocks[0][2].replace(/\n$/, '').split('\n');
  const expectedLines = expected.replaceAll('\r\n', '\n').split('\n');
  for (let i = 0; i < Math.max(actualLines.length, expectedLines.length); i++) {
    assert.equal(actualLines[i], expectedLines[i],
      `${file} line ${i + 1}: expected ${JSON.stringify(expectedLines[i])}, got ${JSON.stringify(actualLines[i])}`);
  }
}

function promptSource(file) {
  return fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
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

test('codex-build Correct block matches runner output', () => {
  const file = 'src/claude/agents/codex-build.md';
  assertExample(file, promptSource(file), expectedExample('codex-build', buildRun()));
});

test('codex-advisor Correct block matches runner output', () => {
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
  const expected = expectedExample('codex-advisor', runDir);
  assertExample(file, promptSource(file), expected);
});

test('codex-review Correct block matches runner output', () => {
  const file = 'src/claude/agents/codex-review.md';
  const result = {
    verdict: 'needs-attention',
    findings: [
      {
        severity: 'high',
        file: 'src/api/auth.ts',
        line_start: 88,
        title: 'The promise is not awaited, and the error is lost',
      },
      { severity: 'medium' },
      { severity: 'medium' },
      { severity: 'low' },
      { severity: 'low' },
      { severity: 'low' },
    ],
  };
  const runDir = makeRun({ result, file: 'review.json', events: successfulEvents });
  assertExample(file, promptSource(file), expectedExample('codex-review', runDir));
});

test('codex-scout Correct block matches runner output', () => {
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
  };
  const runDir = makeRun({ result, events: successfulEvents });
  assertExample(file, promptSource(file), expectedExample('codex-scout', runDir));
});

test('every order agent has a named Correct block comparison', () => {
  const source = fs.readFileSync(new URL(import.meta.url), 'utf8');
  for (const agent of ORDER_AGENTS) {
    assert.ok(source.includes(`\ntest('${agent} Correct block matches runner output',`),
      `${agent} must have a named Correct block comparison`);
  }
});

test('the comparison detects a missing codex-build Model row', () => {
  const file = 'src/claude/agents/codex-build.md';
  const source = promptSource(file).replace(/^Model: <model> at medium effort \(request\)\r?\n/m, '');
  const expected = expectedExample('codex-build', buildRun());
  assert.throws(() => assertExample(file, source, expected), {
    name: 'AssertionError',
    message: /codex-build\.md line \d+: expected "Model: <model> at medium effort \(request\)", got "Report:/,
  });
});
