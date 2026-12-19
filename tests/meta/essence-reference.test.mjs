/** Tests the OW-143 reply command through verdict publication, CLI dispatch and cached delivery. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { main } from '../../bin/llm-bridge.mjs';
import { writeFailure } from '../../src/home/lib/meta/run-state.mjs';
import { RECORDED_STATUS as STATUS } from '../../src/home/lib/runner/recorded-statuses.mjs';
import { AGENTS, collect, prepareVerdict, publishVerdict, renderReply } from '../../src/home/lib/write-meta.mjs';
import { attaching, fixture, order, run, running } from '../runner/attach-fixtures.mjs';
import { validAdvice, validScope } from './advisor-fixtures.mjs';
import { buildResult, COMPLETED_COMMAND } from './test-fixtures.mjs';

const scout = 'codex-scout';
const build = 'codex-build';
const review = 'codex-review';
const advisor = 'codex-advisor';
const arbiter = 'codex-arbiter';
const scoutAnswer = {
  answer: 'The configuration loader validates the settings before returning them to the caller. '
    + 'It checks for required values, names any setting that needs correction and returns the parsed settings. '
    + 'The caller receives a configuration object only after all required values have passed these checks.',
  findings: [], unknowns: [], report_markdown: '# Scout report',
};
const reviewAnswer = { verdict: 'approve', summary: 'Complete review.', findings: [], next_steps: [] };
const arbiterAnswer = {
  recommendation: { option_ids: ['keep'], text: 'Keep the boundary.', mix_rationale: '' },
  rejected: [],
  residual_gaps: [{ option_id: 'keep', gap: 'The documentation needs to catch up.' }],
  strongest_counterargument: 'The rollout takes time.',
  pre_mortem: [{ scenario: 'The rollout stalls.', early_check: 'Read logs.' }],
  prior_advice_review: [], checks: [], probes: [],
};
const capacity = fs.readFileSync(
  new URL('./fixtures/codex-0.160-model-capacity.events.jsonl', import.meta.url), 'utf8',
).trim().split(/\r?\n/).map((line) => JSON.parse(line)).find((event) => event.type === 'turn.failed');

function setup(t, agent, {
  phase = 'default', result, events = [COMPLETED_COMMAND], launch = {},
} = {}) {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'entry.mjs'), 'export default 1;\n\n\n', 'utf8');
  const dir = run(runsRoot, '2026-12-19_090000_recorded run', running(repo, {
    agent, phase, pid: null, source_revision: null, ...launch,
  }), {
    'worker.json': JSON.stringify({ agent, phase, args: ['exec', '--json'],
      profile: { model: 'test-model', effort: 'medium', effort_source: 'request' } }),
    'events.jsonl': events.map((event) => JSON.stringify(event)).join('\n') + '\n',
    'stderr.log': '',
    'state-before.txt': '',
    'state-after.txt': '',
    ...(result === undefined ? {} : { [AGENTS[agent].result]: JSON.stringify(result) }),
    ...(agent === advisor ? { 'advisor-task.json': JSON.stringify({
      options: [{ id: 'keep' }, { id: 'split' }], paths: ['src/entry.mjs'],
      ...(phase === 'advise' ? { scope: { predicted_risks: validScope().predicted_risks, missing_paths: [] } } : {}),
    }) } : {}),
    ...(agent === arbiter ? { 'arbiter-input.json': JSON.stringify({
      version: 1, task: { trigger: 'irreversible', question: 'Which option?', paths: [],
        options: [{ id: 'keep', description: 'Keep the boundary.' }],
        position: { option: 'keep', rationale: 'Preserve the current behavior.' } },
      evidence: [],
    }) } : {}),
  });
  return { dir, attach: () => attaching(order(runsRoot, repo, { agent })) };
}

const prefix = (dir) => `Essence: llm-bridge report essence ${dir} · `;
const log = (dir) => `Log: llm-bridge read ${dir}`;
const report = (dir, file) => `Report: ${path.join(dir, file)} · ${log(dir)}`;

async function checkCommand(row, dir, status, agent, phase) {
  // Pass the printed path as one argument so a folder with spaces survives CLI dispatch.
  const [, command, action, runDir] = /^Essence: llm-bridge (\S+) (\S+) (.*?) · (?:Report|Log): /u.exec(row);
  assert.equal(runDir, dir);
  const output = [];
  const io = { log: (message) => output.push(message), error: assert.fail };
  assert.equal(await main([command, action, runDir], io), 0);
  assert.equal(output[0].split('\n')[0], `Verdict: ${status} | Role: ${agent} | Phase: ${phase}`);
}

for (const [agent, phase, result, reportFile] of [
  [scout, 'default', scoutAnswer, 'report.md'],
  [build, 'default', buildResult([]), 'report.md'],
  [review, 'default', reviewAnswer, 'report.md'],
  [advisor, 'scope', validScope(), 'result.json'],
  [advisor, 'advise', validAdvice(), 'report.md'],
  [arbiter, 'default', arbiterAnswer, 'report.md'],
]) {
  test(`OK ${agent} (${phase}) puts essence before the report and log on the same row`, async (t) => {
    const { dir } = setup(t, agent, {
      phase, result, launch: { retention: { bytes_freed: 1024, runs: 1, days: 7 } },
    });
    const { meta, reply } = await collect(dir, agent, 0);
    assert.equal(meta.status, STATUS.OK, meta.reason);
    const rows = reply.split('\n');
    assert.deepEqual(rows.slice(-3), [
      'Retention: freed 1.0 KB from 1 runs older than 7 days',
      'Model: test-model at medium effort (request)',
      prefix(dir) + report(dir, reportFile),
    ]);
    assert.equal(rows.filter((row) => row.includes('Essence:')).length, 1);
    await checkCommand(rows.at(-1), dir, STATUS.OK, agent, phase);
  });
}

test('FAIL with a recorded answer puts essence before the existing log reference', async (t) => {
  const { dir } = setup(t, build, { result: buildResult([], { verify_passed: false }) });
  const { meta, reply } = await collect(dir, build, 0);
  assert.equal(meta.status, STATUS.FAIL);
  assert.equal(meta.result_ok, true);
  const row = reply.split('\n').at(-1);
  assert.equal(row, prefix(dir) + log(dir));
  await checkCommand(row, dir, STATUS.FAIL, build, 'default');
});

test('OK with a recorded deadline stop still prints a usable essence command', async (t) => {
  const stop = { trigger: 'deadline' };
  const { dir } = setup(t, build, { result: buildResult([]), launch: { stop } });
  const { meta, reply } = await collect(dir, build, 0);
  assert.equal(meta.status, STATUS.OK, meta.reason);
  assert.deepEqual(meta.stop, stop);
  const row = reply.split('\n').at(-1);
  assert.equal(row, prefix(dir) + report(dir, 'report.md'));
  await checkCommand(row, dir, STATUS.OK, build, 'default');
});

test('FAIL with a deadline stop and a filled answer keeps the original log row', async (t) => {
  const stop = { trigger: 'deadline' };
  const { dir } = setup(t, build, {
    result: buildResult([]), launch: { stop, stopped_on_deadline: true },
  });
  const { meta, reply } = await collect(dir, build, 1);
  assert.equal(meta.status, STATUS.FAIL, meta.reason);
  assert.equal(meta.result_ok, true);
  assert.deepEqual(meta.stop, stop);
  assert.equal(reply.split('\n').at(-1), log(dir));
  assert.doesNotMatch(reply, /^Essence:/m);
});

for (const [label, expected, events] of [
  ['LIMIT', STATUS.LIMIT, [{ type: 'error', message: 'quota exhausted' }]],
  ['UNAVAILABLE', STATUS.UNAVAILABLE, [{ type: 'turn.failed', error: {
    message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
  } }]],
  ['CAPACITY', STATUS.CAPACITY, [capacity]],
  ['FAIL without an answer', STATUS.FAIL, [COMPLETED_COMMAND]],
]) {
  test(`${label} keeps the original log row`, async (t) => {
    const { dir } = setup(t, build, { events });
    const { meta, reply } = await collect(dir, build, 1);
    assert.equal(meta.status, expected, meta.reason);
    assert.equal(meta.result_ok, false);
    assert.equal(reply.split('\n').at(-1), log(dir));
    assert.doesNotMatch(reply, /^Essence:/m);
  });
}

test('an operator stop keeps the original log row even if it leaves a filled answer', async (t) => {
  const { dir } = setup(t, build, {
    result: buildResult([]), launch: { stop: { trigger: 'operator-request' } },
  });
  const { meta, reply } = await collect(dir, build, 0);
  assert.equal(meta.status, STATUS.FAIL, meta.reason);
  assert.equal(meta.result_ok, true);
  assert.equal(reply.split('\n').at(-1), log(dir));
  assert.doesNotMatch(reply, /^Essence:/m);
});

test('a runner crash without an answer has no essence command', (t) => {
  const { dir } = setup(t, build);
  const { meta, reply } = writeFailure(dir, build, 'Runner crashed before recording a verdict', { action: 'fail-no-result' });
  assert.equal(meta.result_ok, false);
  assert.equal(reply.split('\n').at(-1), `Run: ${dir}`);
  assert.doesNotMatch(reply, /^Essence:/m);
});

test('a report that cannot be attested still has a usable essence command', async (t) => {
  const { dir } = setup(t, scout, { result: { ...scoutAnswer, report_markdown: '' } });
  const { meta, reply } = await collect(dir, scout, 0);
  assert.equal(meta.status, STATUS.OK, meta.reason);
  assert.equal(meta.report_unavailable.stage, 'render');
  const [row, warning] = reply.split('\n').slice(-2);
  assert.equal(row, prefix(dir) + report(dir, 'result.json'));
  assert.match(warning, /^Report unavailable: /);
  await checkCommand(row, dir, STATUS.OK, scout, 'default');
});

for (const includeEssence of [true, false]) {
  test(`cached delivery corrects report evidence ${includeEssence ? 'with' : 'without'} a saved essence command`, async (t) => {
    const { dir, attach } = setup(t, review, { result: reviewAnswer });
    const { meta, reply } = await collect(dir, review, 0);
    assert.equal(meta.status, STATUS.OK);
    const current = includeEssence ? reply : reply.replace(prefix(dir), '');
    const stale = current.replace(report(dir, 'report.md'), report(dir, 'review.json'));
    const replyFile = path.join(dir, 'reply.txt');
    fs.writeFileSync(replyFile, stale + '\n', 'utf8');
    const { code, lines } = await attach();
    assert.equal(code, 0);
    assert.equal(lines.at(-1), current);
    assert.equal(fs.readFileSync(replyFile, 'utf8'), stale + '\n');
  });
}

test('publication and re-rendering each read the answer once', async (t) => {
  const { dir } = setup(t, review, { result: reviewAnswer });
  const answer = path.join(dir, 'review.json');
  fs.writeFileSync(answer, `\uFEFF  ${JSON.stringify(reviewAnswer)} \r\n`, 'utf8');
  const read = fs.readFileSync;
  let answerReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === answer) answerReads += 1;
    return read(file, ...args);
  });

  const { meta, reply } = await collect(dir, review, 0);
  const row = prefix(dir) + report(dir, 'report.md');
  assert.equal(meta.status, STATUS.OK, meta.reason);
  assert.equal(reply.split('\n').at(-1), row);
  assert.equal(answerReads, 1);

  const rendered = renderReply(dir, review, meta);
  assert.equal(rendered.split('\n').at(-1), row);
  assert.equal(answerReads, 2);
});

test('fresh publication uses the judged answer and its essence command refuses edited bytes', async (t) => {
  const { dir } = setup(t, review, { result: reviewAnswer });
  const prepared = await prepareVerdict(dir, review, 0, {});
  fs.appendFileSync(path.join(dir, 'review.json'), ' ', 'utf8');
  const { meta, reply } = publishVerdict(prepared);
  assert.equal(meta.status, STATUS.OK, meta.reason);
  assert.equal(reply.split('\n').at(-1), prefix(dir) + report(dir, 'report.md'));
  const output = [];
  const io = { log: assert.fail, error: (message) => output.push(message) };
  assert.equal(await main(['report', 'essence', dir], io), 1);
  assert.match(output.join('\n'), /review\.json no longer matches meta\.json#answer_sha256/);
});

test('on re-render, a changed answer digest suppresses the command even when the report remains', async (t) => {
  const { dir } = setup(t, review, { result: reviewAnswer });
  const prepared = await prepareVerdict(dir, review, 0, {});
  const { meta } = publishVerdict(prepared);
  assert.equal(meta.status, STATUS.OK);
  fs.appendFileSync(path.join(dir, 'review.json'), ' ', 'utf8');
  const reply = renderReply(dir, review, meta);
  assert.equal(reply.split('\n').at(-1), report(dir, 'report.md'));
  assert.doesNotMatch(reply, /^Essence:/m);
});
