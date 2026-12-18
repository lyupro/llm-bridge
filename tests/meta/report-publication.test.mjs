import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { runRegistrationBytes, RUN_REGISTRATION_FILE } from '../../src/home/lib/meta/run-registration-record.mjs';
import { composeVerdict } from '../../src/home/lib/meta/verdict-publication.mjs';
import { acquireAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { createStopObservation } from '../../src/home/lib/runner/stop-record.mjs';
import { worker, WORKER_DEPS } from '../../src/home/lib/runner/worker.mjs';
import { AGENTS, collect, prepareVerdict, publishVerdict, renderReply } from '../../src/home/lib/write-meta.mjs';
import { attaching, fixture, order, run, running } from '../runner/attach-fixtures.mjs';
import { validAdvice, validScope } from './advisor-fixtures.mjs';
import { COMPLETED_COMMAND } from './test-fixtures.mjs';

const scout = 'codex-scout';
const advisor = 'codex-advisor';
const review = 'codex-review';
const build = 'codex-build';
const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const runName = '2026-12-18_144123_report';
const reportMarkdown = '# Résumé\r\n\r\nA scout report.\r\n';
const results = {
  [scout]: {
    answer: 'The configuration loader validates the settings before returning them to the caller. '
      + 'It reads the configuration file, checks that required values are present, and reports the name of any '
      + 'setting that needs to be corrected. When all values pass validation, it returns the parsed settings.',
    answers: [], findings: [], unknowns: [], report_markdown: reportMarkdown,
  },
  [advisor]: validAdvice(),
  [review]: { verdict: 'approve', summary: 'Complete review.', findings: [], next_steps: [] },
  [build]: { outcome: 'done', summary: 'Complete build.', changes: [], report_markdown: reportMarkdown },
};

function setup(t, agent, {
  phase = agent === advisor ? 'advise' : 'default', result = results[agent], marked = false,
} = {}) {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'entry.mjs'), 'export default 1;\n\n\n', 'utf8');
  const config = { agent, phase, repo, args: ['exec'], budget_minutes: 1, order_id: 'order-1', is_git_repo: false };
  const answer = AGENTS[agent].result;
  const runDir = run(runsRoot, marked ? '2026-12-18_144123.rid1_report' : runName, running(repo, {
    agent, phase, pid: null, ...(marked ? { settlement_generation: 1 } : {}),
  }), {
    'worker.json': JSON.stringify(config),
    'task.md': 'Collect and summarize the source evidence.\n',
    'events.jsonl': JSON.stringify(COMPLETED_COMMAND) + '\n',
    'stderr.log': '',
    [answer]: JSON.stringify(result),
    ...(agent === advisor ? {
      'advisor-task.json': JSON.stringify({
        options: [{ id: 'keep', description: 'Keep it.' }, { id: 'split', description: 'Split it.' }],
        paths: ['src/entry.mjs'],
        scope: { run: 'scope', predicted_risks: validScope().predicted_risks, missing_paths: [] },
      }),
    } : {}),
  });
  if (marked) {
    publishRunId(runDir, runId);
    fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes({
      version: 1, runId, settlementGeneration: 1, orderId: config.order_id, phase, agent,
      registeredAt: '2026-12-18T14:41:23.000Z', requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }));
  }
  const write = (name, value) => fs.writeFileSync(path.join(runDir, name), value, 'utf8');
  const read = (name) => fs.readFileSync(path.join(runDir, name), 'utf8');
  return {
    runDir, report: path.join(runDir, 'report.md'), answer: path.join(runDir, answer), write, read,
    json: (name) => JSON.parse(read(name)),
    attach: () => attaching(order(runsRoot, repo, { agent })),
  };
}

async function finishWorker(runDir, { marked, exit = 0 }) {
  const observation = createStopObservation();
  observation.exit(exit, null);
  let workerExit;
  const deps = {
    ...WORKER_DEPS,
    admitWorker: async () => ({ admitted: true, ...(marked ? { credential: { runId } } : {}) }),
    async acquireTerminalAuthority() {
      const gate = await acquireAttemptGate({ runDir, runId, role: 'worker' });
      assert.equal(gate.gated, true);
      return { authorized: true, gate, release: gate.release };
    },
    runCodex: async () => ({
      exit, stop: observation.snapshot(true, 10), stoppedOnDeadline: false, elapsedMs: 10,
      stdioDrained: true, arrivals: { lines: 1 },
    }),
    commitRunRecord() {},
    exit(code) { workerExit = code; },
  };
  setWorkerDir(runDir);
  try {
    await worker(runDir, deps);
  } finally {
    setWorkerDir(null);
  }
  return workerExit;
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

for (const agent of [scout, advisor, review]) {
  for (const marked of [false, true]) {
    test(`${agent} publishes and attests once through the ${marked ? 'marked' : 'unmarked'} worker`, {
      skip: marked && kernelLockStrategy() === null,
    }, async (t) => {
      const run = setup(t, agent, { marked });
      const sequence = [];
      const rename = fs.renameSync;
      const read = fs.readFileSync;
      const write = fs.writeFileSync;
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === run.report) sequence.push('atomic report');
        if (path.basename(to) === 'meta.json') sequence.push('verdict');
        return rename(from, to);
      });
      t.mock.method(fs, 'readFileSync', (file, ...args) => {
        if (file === run.report) sequence.push('read back');
        return read(file, ...args);
      });
      t.mock.method(fs, 'writeFileSync', (file, ...args) => {
        if (file === run.report) sequence.push('legacy report');
        return write(file, ...args);
      });
      assert.equal(await finishWorker(run.runDir, { marked }), 0, run.read('reply.txt'));
      assert.deepEqual(sequence, ['atomic report', 'read back', 'verdict']);
      const meta = run.json('meta.json');
      const bytes = read(run.report);
      assert.equal(meta.status, 'OK');
      assert.equal(meta.report_sha256, digest(bytes));
      assert.equal(meta.answer_sha256, digest(read(run.answer)));
      assert.equal(Object.hasOwn(meta, 'report_unavailable'), false);
      assert.ok(run.read('reply.txt').includes(`Report: ${run.report} · Log: `));
      if (agent === scout) assert.deepEqual(bytes, Buffer.from(reportMarkdown + '\n', 'utf8'));
      if (marked) {
        const receipt = run.json('settlement.json');
        assert.equal(receipt.outcome, 'OK');
        const [file, sha256] = agent === review ? ['review.json', digest(read(run.answer))] : ['report.md', meta.report_sha256];
        assert.deepEqual(receipt.artifacts.report, { path: file, sha256, reason: null });
      }
    });
  }
}

function assertUnattested(meta) {
  assert.equal(Object.hasOwn(meta, 'report_sha256'), false);
}

for (const [agent, phase, result, exit, expectedStatus] of [
  [advisor, 'scope', validScope(), 0, 'OK'],
  [advisor, 'unknown', results[advisor], 0, 'FAIL'],
  [advisor, 'advise', {}, 1, 'FAIL'],
  [review, 'default', {}, 1, 'FAIL'],
  [scout, 'default', { answer: 'A short answer.', report_markdown: reportMarkdown }, 0, 'FAIL'],
]) {
  test(`${agent} ${phase} with ${expectedStatus} publishes no attestation`, async (t) => {
    const run = setup(t, agent, { phase, result });
    const code = await finishWorker(run.runDir, { marked: false, exit });
    assert.equal(code, expectedStatus === 'OK' ? 0 : 1);
    const meta = run.json('meta.json');
    assert.equal(meta.status, expectedStatus);
    assert.equal(Object.hasOwn(meta, 'answer_sha256'), false);
    if (phase === 'unknown') assert.match(meta.reason, /missing a valid advisor phase/);
    assertUnattested(meta);
    assert.equal(Object.hasOwn(meta, 'report_unavailable'), false);
    if (agent === scout) assert.equal(run.read('report.md'), reportMarkdown + '\n');
    else assert.equal(fs.existsSync(run.report), false);
  });
}

test('build collection leaves the existing extracted report unattested', async (t) => {
  const run = setup(t, build);
  run.write('report.md', reportMarkdown + '\n');
  const { meta } = await collect(run.runDir, build, 0);
  assertUnattested(meta);
  assert.equal(Object.hasOwn(meta, 'report_unavailable'), false);
  assert.equal(run.read('report.md'), reportMarkdown + '\n');
});

test('publication uses the advisor phase recorded with the verdict', async (t) => {
  const run = setup(t, advisor);
  const prepared = await prepareVerdict(run.runDir, advisor, 0, {});
  assert.equal(prepared.status, 'OK', prepared.reason);
  const { meta } = publishVerdict({ ...prepared, leadingMeta: { ...prepared.leadingMeta, phase: null } });
  assert.equal(meta.status, 'OK');
  assertUnattested(meta);
  assert.equal(Object.hasOwn(meta, 'report_unavailable'), false);
  assert.equal(fs.existsSync(run.report), false);
});

test('review publication renders from the parsed answer that decided the verdict', async (t) => {
  const run = setup(t, review);
  const prepared = await prepareVerdict(run.runDir, review, 0, {});
  assert.equal(prepared.status, 'OK', prepared.reason);
  run.write('review.json', JSON.stringify({ ...results[review], summary: 'Different answer on disk.' }));
  const { meta } = publishVerdict(prepared);
  const report = run.read('report.md');
  assert.match(report, /^> Complete review\.$/m);
  assert.doesNotMatch(report, /Different answer/);
  assert.equal(meta.report_sha256, digest(report));
});

for (const reportMarkdown of [undefined, '']) {
  test(`an OK scout with ${reportMarkdown === undefined ? 'no' : 'empty'} report_markdown reports a render failure`, async (t) => {
    const run = setup(t, scout, { result: { ...results[scout], report_markdown: reportMarkdown } });
    assert.equal(await finishWorker(run.runDir, { marked: false }), 0);
    assert.deepEqual(run.json('meta.json').report_unavailable, { stage: 'render', reason: 'report_markdown is empty or missing' });
    assert.equal(fs.existsSync(run.report), false);
    assert.ok(run.read('reply.txt').includes(`Report: ${run.answer} · Log: `));
  });
}

for (const [agent, renderField] of [[scout, 'report_markdown'], [advisor, 'why'], [review, 'summary']]) {
  for (const stage of ['render', 'write', 'verification']) {
    test(`${agent} keeps its answer and verdict after a report ${stage} failure`, async (t) => {
      const run = setup(t, agent);
      const prepared = await prepareVerdict(run.runDir, agent, 0, {});
      assert.equal(prepared.status, 'OK', prepared.reason);
      const originalAnswer = fs.readFileSync(run.answer);
      const normalReply = renderReply(run.runDir, agent, composeVerdict(prepared));
      const fail = () => { throw new Error(`injected ${stage} failure\r\n${'Ω'.repeat(220)}`); };
      if (stage === 'render') {
        Object.defineProperty(prepared.result, renderField, { get: fail });
      } else if (stage === 'write') {
        const rename = fs.renameSync;
        t.mock.method(fs, 'renameSync', (from, to) => to === run.report ? fail() : rename(from, to));
      } else {
        const read = fs.readFileSync;
        t.mock.method(fs, 'readFileSync', (file, ...args) => file === run.report ? fail() : read(file, ...args));
      }

      const { meta, reply } = publishVerdict(prepared);
      assert.equal(meta.status, 'OK');
      assert.equal(meta.reason, prepared.reason);
      assert.equal(meta.reason_rule, prepared.rule);
      assertUnattested(meta);
      assert.equal(meta.answer_sha256, digest(originalAnswer));
      assert.equal(meta.report_unavailable.stage, stage);
      assert.match(meta.report_unavailable.reason, new RegExp(`^injected ${stage} failure Ω+\\.\\.\\.$`));
      assert.equal(meta.report_unavailable.reason.length, 200);
      assert.deepEqual(run.json('meta.json'), meta);
      assert.deepEqual(fs.readFileSync(run.answer), originalAnswer);
      const rows = reply.split('\n');
      assert.deepEqual(rows.slice(0, -1), normalReply.split('\n'));
      assert.match(rows.at(-1), /^Report unavailable: the answer is complete\. The report file could not be attested and cannot be exported/);
      assert.ok(rows.at(-1).includes(meta.report_unavailable.reason));
      assert.ok(reply.includes(`Report: ${run.answer} · Log: `));
      assert.doesNotMatch(reply, /^Action:/m);
      assert.equal(renderReply(run.runDir, agent, run.json('meta.json')), reply);
    });
  }
}

test('a verification mismatch leaves an on-disk report unattested and links the structured answer', async (t) => {
  const run = setup(t, review);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) =>
    file === run.report ? Buffer.from('different bytes', 'utf8') : read(file, ...args));
  const { meta, reply } = await collect(run.runDir, review, 0);
  assert.equal(meta.status, 'OK');
  assertUnattested(meta);
  assert.deepEqual(meta.report_unavailable, { stage: 'verification', reason: 'bytes differ' });
  assert.equal(fs.existsSync(run.report), true);
  assert.ok(reply.includes(`Report: ${run.answer} · Log: `));
});

test('replies keep one recorded warning after worker death and from cached text', async (t) => {
  const run = setup(t, scout, { result: { ...results[scout], report_markdown: '' } });
  const { reply } = await collect(run.runDir, scout, 0);
  const warning = reply.split('\n').at(-1);
  const workerDeath = await run.attach();
  assert.equal(workerDeath.code, 0);
  assert.equal(workerDeath.lines.join('\n').split('\n').filter((row) => row === warning).length, 1);
  assert.doesNotMatch(workerDeath.lines.join('\n'), /^Action:/m);

  run.write('reply.txt', reply + '\n');
  const cached = await run.attach();
  assert.equal(cached.code, 0);
  assert.equal(cached.lines.at(-1), reply);

  const stale = reply.replace(run.answer, run.report).split('\n').slice(0, -1).join('\n');
  run.write('reply.txt', stale + '\n');
  const rebuilt = await run.attach();
  assert.equal(rebuilt.code, 0);
  assert.equal(rebuilt.lines.at(-1), reply);
  assert.equal(run.read('reply.txt'), stale + '\n');
});

test('redelivery leaves a changed review report alone and uses the structured answer if the file disappears', async (t) => {
  const run = setup(t, review);
  const { meta, reply } = await collect(run.runDir, review, 0);
  run.write('reply.txt', reply + '\n');
  run.write('report.md', 'Edited after verdict.\n');
  assert.equal((await run.attach()).code, 0);
  assert.deepEqual(run.json('meta.json'), meta);
  fs.renameSync(run.report, path.join(run.runDir, 'renamed-report.md'));
  const missing = await run.attach();
  assert.equal(missing.code, 0);
  assert.ok(missing.lines.at(-1).includes(`Report: ${run.answer} · Log: `));
  assert.equal(run.read('reply.txt'), reply + '\n');
});
