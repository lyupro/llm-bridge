/** Exercises the report essence CLI's saved-record boundary and refusal behavior. */
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { main } from '../../bin/llm-bridge.mjs';
import { reportEssence } from '../../cli/report-essence.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { recordStartup } from './startup-load-recorder.mjs';

function fixture(t, { meta = {}, status = {}, digest = true, answer = true, questions = true } = {}) {
  const root = makeTempTree('report-essence-');
  t.after(() => removeTempTree(root));
  const run = path.join(root, 'recorded run');
  fs.mkdirSync(run);
  const facts = { agent: 'codex-scout', phase: 'default', status: 'OK', ...meta };
  const name = facts.agent === 'codex-review' ? 'review.json' : 'result.json';
  const source = `\uFEFF${JSON.stringify({
    answer: 'Both routes are available.',
    answers: [
      { question_id: 'Q2', answer: 'Conclusion: The second route is available.\nIt is registered.', evidence: ['src/window two.mjs:4'] },
      { question_id: 'Q1', answer: 'The first route is available.', evidence: ['src/route.mjs:9'] },
    ],
    unknowns: ['The retry interval.'],
    summary: 'Review complete.',
    verdict: 'approve',
    report_markdown: 'Embedded Markdown is not an essence field.',
  })} \r\n`;
  const file = (name) => path.join(run, name);
  const write = (name, value) => fs.writeFileSync(file(name), value, 'utf8');
  if (digest) facts.answer_sha256 = createHash('sha256').update(source, 'utf8').digest('hex');
  if (answer) write(name, source);
  write('meta.json', JSON.stringify(facts));
  const { agent, phase, status: recorded } = facts;
  write('status.json', JSON.stringify({ state: 'finished', agent, phase, status: recorded, ...status }));
  if (questions) write('questions.json', JSON.stringify([{ id: 'Q1' }, { id: 'Q2' }]));
  write('report.md', 'Detailed Markdown is not to be opened.');
  write('events.jsonl', 'Transport is not to be opened.');
  return { run, file, name };
}

function refusal(run, pattern) {
  const result = reportEssence({ run });
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, pattern);
  return result.output;
}

test('real CLI prints a matching, digest-checked essence to stdout', async (t) => {
  const { run, file } = fixture(t);
  const { child } = await recordStartup(['report', 'essence', run]);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  const lines = child.stdout.trimEnd().split('\n');
  assert.deepEqual(lines.slice(0, 3), [
    'Verdict: OK | Role: codex-scout | Phase: default',
    'Essence, not the full report',
    'answer: Both routes are available.',
  ]);
  assert.ok(lines.indexOf('question_id: Q1') < lines.indexOf('question_id: Q2'));
  assert.ok(lines.includes('answer (excerpt): The first route is available.'));
  assert.ok(lines.includes('answer (conclusion): The second route is available.'));
  assert.ok(lines.includes('evidence: src/window two.mjs:4'));
  assert.equal(lines.at(-1), `Detailed report: ${file('report.md')}`);
  assert.doesNotMatch(child.stdout, /Omitted:|answer digest|Embedded Markdown|Detailed Markdown/);
});

test('essence reads only the named scout records and leaves their bytes and metadata intact', (t) => {
  const { run, file } = fixture(t);
  const snapshot = () => fs.readdirSync(run).map((name) =>
    [name, fs.readFileSync(file(name)), fs.statSync(file(name)).mtimeMs]);
  const before = snapshot();
  const expected = ['status.json', 'meta.json', 'result.json', 'questions.json'].map(file);
  const actual = [];
  const readFileSync = fs.readFileSync;
  const spy = t.mock.method(fs, 'readFileSync', (opened, ...args) => {
    assert.ok(expected.includes(opened), `Unexpected read of ${opened}`);
    actual.push(opened);
    return readFileSync(opened, ...args);
  });
  const types = [];
  const hook = createHook({ init(_id, type) { types.push(type); } }).enable();
  try {
    const result = reportEssence({ run });
    assert.equal(result.exitCode, 0, result.output);
  } finally {
    hook.disable();
    spy.mock.restore();
  }
  assert.deepEqual(actual, expected);
  assert.doesNotMatch(types.join(' '), /Timeout|PROCESSWRAP/);
  assert.deepEqual(snapshot(), before);
});

test('legacy scouts retain their recorded answer order and disclose the missing digest', (t) => {
  const { run } = fixture(t, { digest: false, questions: false });
  const { exitCode, output } = reportEssence({ run });
  assert.equal(exitCode, 0, output);
  assert.match(output, /No answer digest was recorded[^\n]*\n/u);
  assert.match(output, /question_id: Q2[\s\S]*question_id: Q1/u);
});

test('review opens the role answer without reading the scout questions', (t) => {
  const { run, file } = fixture(t, { meta: { agent: 'codex-review' } });
  const read = fs.readFileSync;
  const spy = t.mock.method(fs, 'readFileSync', read);
  const { exitCode, output } = reportEssence({ run });
  assert.equal(exitCode, 0, output);
  assert.match(output, /verdict: approve/);
  assert.deepEqual(spy.mock.calls.map(({ arguments: [name] }) => name), ['status.json', 'meta.json', 'review.json'].map(file));
});

test('a non-OK run displays its recorded reason and any recorded answer', (t) => {
  const { run } = fixture(t, { meta: { status: 'LIMIT', reason: 'Quota hit\u001b[0m\r\nRetry later.' } });
  const { exitCode, output } = reportEssence({ run });
  assert.equal(exitCode, 0, output);
  assert.match(output, /^Verdict: LIMIT[\s\S]*reason: Quota hit\\u\{1b\}\[0m Retry later\.[\s\S]*answer: Both routes/);
  assert.doesNotMatch(output, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u);
});

test('an unsuccessful run with no answer refuses and preserves the recorded reason and locator', (t) => {
  const { run, file } = fixture(t, { meta: { status: 'FAIL', reason: 'Worker did not start.' }, answer: false });
  const output = refusal(run, /Verdict: FAIL[\s\S]*reason: Worker did not start\.[\s\S]*result\.json is missing\./);
  assert.ok(output.endsWith(`Detailed report: ${file('report.md')}`));
});

test('a verdict from a newer package version is shown as recorded', (t) => {
  const { run } = fixture(t, { meta: { status: 'PARTIAL', reason: 'Half of the work is done.' } });
  const { exitCode, output } = reportEssence({ run });
  assert.equal(exitCode, 0, output);
  assert.match(output, /^Verdict: PARTIAL[\s\S]*reason: Half of the work is done\./);
});

test('a changed answer cannot be rendered even when the report remains', (t) => {
  const { run, name, file } = fixture(t);
  fs.appendFileSync(file(name), ' ', 'utf8');
  const output = refusal(run, /result\.json no longer matches meta\.json#answer_sha256/);
  assert.ok(output.endsWith(`Detailed report: ${file('report.md')}`));
  assert.doesNotMatch(output, /Both routes/);
});

for (const [label, opts, message] of [
  ['relative paths', {}, /full path to the run folder/],
  ['running status', { status: { state: 'running' } }, /still records the run as running/],
  ['contradictory status outcome', { status: { status: 'FAIL' } }, /status\.json#status contradicts/],
  ['contradictory status role', { status: { agent: 'codex-build' } }, /status\.json#agent contradicts/],
  ['contradictory status phase', { status: { phase: 'scope' } }, /status\.json#phase contradicts/],
  ['contradictory state', { status: { state: 'failed' } }, /status\.json#state contradicts/],
  ['a missing verdict', { meta: { status: '' } }, /meta\.json has no recorded verdict/],
  ['missing OK answer', { answer: false }, /result\.json is missing/],
]) {
  test(`essence refuses ${label}`, (t) => {
    const { run } = fixture(t, opts);
    refusal(label === 'relative paths' ? path.basename(run) : run, message);
  });
}

test('a running run is diagnosed even before the verdict file exists', (t) => {
  const { run, file } = fixture(t, { status: { state: 'running' } });
  fs.renameSync(file('meta.json'), file('pending.json'));
  refusal(run, /still records the run as running/);
});

test('each report action retains its own arity and usage', async () => {
  const messages = [];
  const io = { log: (msg) => messages.push(msg), error: (msg) => messages.push(msg) };
  const usage = 'llm-bridge report essence <absolute run folder>';
  assert.equal(await main(['report', '-h'], io), 0);
  assert.match(messages.pop(), /essence +Read the decision and key evidence/);
  assert.equal(await main(['report', 'essence', '-h'], io), 0);
  assert.ok(messages.pop().includes(usage));
  assert.equal(await main(['--help'], io), 0);
  assert.ok(messages.pop().includes(usage));
  for (const [action, args, suffix] of [
    ['essence', [], '<absolute run folder>'],
    ['essence', ['run', 'destination'], '<absolute run folder>'],
    ['export', ['run'], '<run> <path>'],
    ['reconstruct', ['run'], '<absolute run folder> <path>'],
  ]) {
    assert.equal(await main(['report', action, ...args], io), 2);
    assert.equal(messages.pop(), `Usage: llm-bridge report ${action} ${suffix}`);
  }
});
