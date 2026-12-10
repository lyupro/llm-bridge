/** Plan_80 E13 O5: a resume repeats the frozen pass without spending another continuation. */
import { test } from 'node:test';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempTree } from '../temp-tree.mjs';
import { validScope } from '../meta/advisor-fixtures.mjs';
import { expectedReadPromptProtocolReasons } from '../order-guard/expected-data.mjs';
import { READ_PROMPT_PROTOCOL } from '../../src/home/lib/runner/git-read-prompt.mjs';
import { passGate } from '../../src/home/lib/runner/pass-gate.mjs';
import { orderRuleMessage } from '../../src/home/lib/order-rules.mjs';
import { readResumeInputs } from '../../src/home/lib/runner/resume-inputs.mjs';

const S = '2026-10-03_180000_scope';
const A = '2026-10-03_180100_advise';
const R = '2026-10-03_180200_repeat';
const START = '2026-10-03T18:00:00.000Z';
const STOP = '2026-10-03T18:01:00.000Z';
const THREAD = 'resume-pass-gate-thread';
const REASON = 'finish the stopped pass';
const TASK = '## Options\n- keep: Keep the boundary.\n- split: Split the boundary.\n## Paths\n- source.mjs\n';

function fixture() {
  const root = makeTempTree('resume-pass-gate-');
  const repoRoot = path.join(root, 'repo');
  const projectRunsRoot = path.join(root, 'runs');
  const codexHome = path.join(root, 'codex-home');
  for (const dir of [repoRoot, projectRunsRoot, codexHome]) fs.mkdirSync(dir);
  return {
    repoRoot, projectRunsRoot, codexHome,
    opts: { agent: 'codex-advisor', phase: 'advise', slug: 'tradeforge', orderId: 'o', continue: true },
  };
}

function run(tree, name, status, meta, artifacts = {}) {
  const dir = path.join(tree.projectRunsRoot, name);
  fs.mkdirSync(dir);
  const record = {
    agent: 'codex-advisor', phase: 'scope', repo: tree.repoRoot, slug: tree.opts.slug,
    order_id: 'o', state: 'finished', started_at: START, task_hash: 'frozen-task-hash', ...status,
  };
  fs.writeFileSync(path.join(dir, 'status.json'), `${JSON.stringify(record)}\n`);
  // Plan_80 E13: exercise the real eligibility and liveness judges, not cached eligibility.
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
    agent: record.agent, phase: record.phase, status: 'FAIL', result_ok: false, session_id: THREAD,
    stop: { trigger: 'deadline', tree_stop: { state: 'stopped' },
      session: { state: 'observed', last_record_at: STOP } },
    ...meta,
  })}\n`);
  const files = {
    'worker.json': JSON.stringify({
      profile: { model: 'fixture-model' },
      read_prompt_protocol: READ_PROMPT_PROTOCOL,
    }),
    'events.jsonl': `${JSON.stringify({ type: 'thread.started', thread_id: THREAD })}\n`,
    'task-original.md': TASK,
    'schema.json': '{"type":"object"}\n',
    ...(record.agent === 'codex-advisor' && ['scope', 'advise'].includes(record.phase)
      ? { 'advisor-task.json': '{"frozen":true}\n' } : {}),
    ...artifacts,
  };
  for (const [file, body] of Object.entries(files)) {
    if (body !== null) fs.writeFileSync(path.join(dir, file), body);
  }
  return dir;
}

function session(tree, lastRecordAt) {
  // The reader selects the run's local start day; derive it so the fixture works in any timezone.
  const day = new Date(START);
  const folder = path.join(tree.codexHome, 'sessions', String(day.getFullYear()),
    String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `rollout-2026-10-03T18-00-00-${THREAD}.jsonl`),
    `${JSON.stringify({ timestamp: lastRecordAt, ordinal: 1, type: 'session_meta', payload: { id: THREAD } })}\n`);
}

function adviseFixture() {
  const tree = fixture();
  const scope = run(tree, S, {}, { status: 'OK' });
  fs.writeFileSync(path.join(scope, 'result.json'), JSON.stringify(validScope()));
  run(tree, A, { phase: 'advise', continued_from: S }, {});
  return tree;
}

async function gate(tree, kind, name, options = {}, taskText = TASK) {
  // Plan_80 E13: real session reads must never inspect the operator's Codex home.
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = tree.codexHome;
  try {
    return await passGate({
      ...tree, opts: { ...tree.opts, ...options }, taskText,
      header: { grant: { kind, run: name, reason: REASON } },
    });
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  }
}

function refusal(message, exitCode = 2, variant = 'grant-decision') {
  return (error) => {
    assert.equal(error.exitCode, exitCode);
    if (typeof message === 'string') assert.ok(error.message.startsWith(message), error.message);
    else assert.match(error.message, message);
    const lines = error.message.split(/\r?\n/);
    const row = orderDiagnosticMessage('next-action', { variant });
    assert.deepEqual(lines.filter((line) => line.startsWith('Action: ')), [row]);
    assert.equal(lines.at(-1), row);
    assert.match(lines.at(-2), /The run folder was not created; quota was not spent\.$/);
    return true;
  };
}

test('resume advise carries its original OK scope and returns only resume provenance', async () => {
  const tree = adviseFixture();
  session(tree, STOP);
  const result = await gate(tree, 'resume', A);
  assert.equal(result.resumedFrom, A);
  assert.equal(result.retryOf, null);
  assert.deepEqual(result.continuationGrant, { run: S, reason: REASON });
  assert.equal(result.advisorTask, null);
  // OW-097 D4: only a fresh arbiter launch freezes inputs; a resume never builds them.
  assert.equal(result.arbiterInput, null);
  assert.equal(result.resumeInputs.thread_id, THREAD);
  assert.deepEqual(result.resumeInputs.files, {
    'task-original.md': TASK, 'schema.json': '{"type":"object"}\n',
    'advisor-task.json': '{"frozen":true}\n',
  });
  assert.deepEqual(result.startedChain, [S, A]);
  assert.deepEqual(Object.keys(result).sort(), [
    'advisorTask', 'arbiterInput', 'chain', 'continuationGrant', 'resumeInputs', 'resumedFrom', 'retryOf', 'startedChain', 'taskHash',
  ]);
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S, A]);
});

test('resume does not regenerate the advisor task from changed task or scope result', async () => {
  const tree = fixture();
  // Plan_80 E13: metadata still proves an OK scope; replay must not parse its result or the new task.
  run(tree, S, {}, { status: 'OK' });
  run(tree, A, { phase: 'advise', continued_from: S }, {});
  session(tree, STOP);
  const result = await gate(tree, 'resume', A, {}, 'not a fresh advisor task');
  assert.equal(result.advisorTask, null);
  assert.deepEqual(result.continuationGrant, { run: S, reason: REASON });
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S, A]);
});

test('resume still refuses an unsuccessful carried scope before creating a folder', async () => {
  const tree = fixture();
  run(tree, S, {}, {});
  run(tree, A, { phase: 'advise', continued_from: S }, {});
  session(tree, STOP);
  await assert.rejects(gate(tree, 'resume', A), refusal(/continued run meta.json failed status must be 'OK'/, 1));
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S, A]);
});

test('an OK named run refuses with resume-grant-usable before any session read', async () => {
  const tree = fixture();
  run(tree, A, { phase: 'advise' }, { status: 'OK' });
  await assert.rejects(gate(tree, 'resume', A), refusal(orderRuleMessage('resume-grant-usable', {
    violation: 'ended-ok', run: A,
  })));
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [A]);
});

test('a non-last named run refuses with resume-grant-usable and creates no folder', async () => {
  const tree = adviseFixture();
  run(tree, R, { phase: 'advise', resumed_from: A, continued_from: S }, {});
  await assert.rejects(gate(tree, 'resume', A), refusal(orderRuleMessage('resume-grant-usable', {
    violation: 'not-last', run: A,
  })));
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S, A, R]);
});

test('advisor scope resume bypasses the scope continuation rule and has no continuation base', async () => {
  const tree = fixture();
  run(tree, S, {}, {});
  session(tree, STOP);
  const result = await gate(tree, 'resume', S, { phase: 'scope' });
  assert.equal(result.resumedFrom, S);
  assert.equal(result.retryOf, null);
  assert.equal(result.continuationGrant, null);
  assert.equal(result.advisorTask, null);
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S]);
});

test('resume refuses changing either the named pass agent or its phase', async () => {
  for (const options of [{ agent: 'codex-scout' }, { phase: 'scope' }]) {
    const tree = adviseFixture();
    await assert.rejects(gate(tree, 'resume', A, options), refusal(orderRuleMessage('resume-pass-identity', {
      agent: 'codex-advisor', phase: 'advise',
    })));
    assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S, A]);
  }
});

test('resume refuses a run without stop evidence before reading its thread', async () => {
  const tree = fixture();
  run(tree, A, { phase: 'advise' }, { stop: null });
  await assert.rejects(gate(tree, 'resume', A), refusal(/Resume is refused:.*stop-record-missing/));
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [A]);
});

test('resume refuses an unreadable thread in the temporary Codex home', async () => {
  const tree = adviseFixture();
  await assert.rejects(gate(tree, 'resume', A), refusal(orderRuleMessage('resume-grant-usable', {
    violation: 'thread-unreadable', run: A, state: 'missing', reason: null,
  })));
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S, A]);
});

test('resume refuses a thread that advanced after the recorded stop', async () => {
  const tree = adviseFixture();
  const advancedAt = '2026-10-03T18:02:00.000Z';
  session(tree, advancedAt);
  await assert.rejects(gate(tree, 'resume', A), refusal(orderRuleMessage('resume-grant-usable', {
    violation: 'thread-advanced-after-stop', run: A, recordedAt: STOP, currentAt: advancedAt,
  })));
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S, A]);
});

test('retry retains its original scope and advisor task and has no resume provenance', async () => {
  const tree = adviseFixture();
  const result = await gate(tree, 'retry', A);
  assert.equal(result.resumedFrom, null);
  assert.equal(result.resumeInputs, null);
  assert.equal(result.retryOf, A);
  assert.deepEqual(result.continuationGrant, { run: S, reason: REASON });
  assert.equal(result.advisorTask.scope.run, S);
  assert.deepEqual(result.advisorTask.scope.predicted_risks, validScope().predicted_risks);
  assert.deepEqual(result.advisorTask.scope.missing_paths, validScope().missing_paths);
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S, A]);
});

for (const [artifacts, reasons] of [
  [{ 'advisor-task.json': null }, ['artifact-missing:advisor-task.json']],
  [{ 'schema.json': null }, ['artifact-missing:schema.json']],
  [{ 'worker.json': '{}' }, ['profile-missing', ...expectedReadPromptProtocolReasons]],
  [{ 'schema.json': null, 'worker.json': '{}' },
    ['profile-missing', ...expectedReadPromptProtocolReasons, 'artifact-missing:schema.json']],
]) {
  test(`resume refuses unusable frozen inputs before creating a folder: ${reasons.join(', ')}`, async () => {
    const tree = fixture();
    const dir = run(tree, S, {}, {}, artifacts);
    session(tree, STOP);
    assert.deepEqual(readResumeInputs(dir), { ok: false, reasons });
    await assert.rejects(gate(tree, 'resume', S, { phase: 'scope' }), refusal(orderRuleMessage('resume-grant-usable', {
      violation: 'inputs-unusable', run: S, reasons,
    })));
    assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S]);
  });
}

test('a repeated resume grant attaches before the named run becomes a not-last refusal', async () => {
  const tree = adviseFixture();
  run(tree, R, { phase: 'advise', resumed_from: A, continued_from: S }, { status: 'OK' }, {
    'reply.txt': 'OK — resumed pass finished\n',
  });
  const lines = [];
  const original = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  try {
    assert.deepEqual(await gate(tree, 'resume', A), { exitCode: 0 });
  } finally {
    console.log = original;
  }
  assert.match(lines[1], /previous run started at .*; no new work was started/);
  assert.equal(lines[2], 'OK — resumed pass finished');
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S, A, R]);
});

test('a repeated resume naming another ledger refuses instead of attaching to the resumed run', async () => {
  // OW-083 R1: the gate must hand the order's ledger to attach, or the repeat skips the comparison.
  const tree = adviseFixture();
  run(tree, R, { phase: 'advise', resumed_from: A, continued_from: S }, { status: 'OK' }, {
    'reply.txt': 'OK — resumed pass finished\n',
    'advisor-task.json': JSON.stringify({ decisions: 'docs/decisions.md' }),
  });
  const lines = [];
  const original = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  try {
    assert.deepEqual(await gate(tree, 'resume', A, { decisions: 'docs/other.md' }), { exitCode: 2 });
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /decisions ledger .*decisions\.md.*other\.md/);
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [S, A, R]);
});

test('a resume grant for another repository refuses before attaching to its repeated run', async () => {
  const tree = fixture();
  const runRepo = path.join(tree.repoRoot, 'other-repo');
  run(tree, A, { phase: 'advise', repo: runRepo }, {});
  run(tree, R, { phase: 'advise', resumed_from: A }, { status: 'OK' }, {
    'reply.txt': 'OK - must not attach\n',
  });
  tree.beforeWait = () => assert.fail('must not wait for another repository');
  const lines = [];
  const original = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  try {
    await assert.rejects(gate(tree, 'resume', A), (error) => {
      refusal(/a grant cannot move an order to another repository/, 2, 'usage')(error);
      assert.ok(error.message.includes(`the named run ${JSON.stringify(A)} was recorded for repository ${JSON.stringify(runRepo)}`));
      assert.ok(error.message.includes(`but this task file belongs to ${JSON.stringify(tree.repoRoot)}`));
      assert.match(error.message, /run the order from a task file in the run's repository or use a new order id/);
      return true;
    });
  } finally {
    console.log = original;
  }
  assert.deepEqual(lines, []);
  assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [A, R]);
});


for (const phase of ['scope', 'advise']) {
  for (const decisions of [undefined, 'docs/decisions.md', 'docs/./decisions.md',
    ...(process.platform === 'win32' ? ['DOCS\\decisions.md'] : [])]) {
    test(phase + ' resume keeps its frozen ledger with header ' + String(decisions), async () => {
      const tree = fixture();
      const raw = '\ufeff' + JSON.stringify({ decisions: 'docs/decisions.md', frozen: true });
      run(tree, A, { phase }, {}, { 'advisor-task.json': raw });
      session(tree, STOP);
      const result = await gate(tree, 'resume', A, { phase, decisions });
      assert.equal(result.advisorTask, null);
      assert.equal(result.resumeInputs.files['advisor-task.json'], raw);
      assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [A]);
    });
  }
  for (const frozenDecisions of [undefined, null, 'docs/decisions.md']) {
    test(phase + ' resume refuses replacing ledger ' + String(frozenDecisions) + ' before launch', async () => {
      const tree = fixture();
      run(tree, A, { phase }, {}, { 'advisor-task.json': JSON.stringify({ decisions: frozenDecisions }) });
      session(tree, STOP);
      const decisions = 'docs/other.md';
      await assert.rejects(gate(tree, 'resume', A, { phase, decisions }), refusal(orderRuleMessage('resume-grant-usable', {
        violation: 'ledger-replaced', run: A, frozenDecisions: frozenDecisions ?? null, decisions,
      })));
      assert.deepEqual(fs.readdirSync(tree.projectRunsRoot), [A]);
    });
  }
}
