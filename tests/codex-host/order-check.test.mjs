import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { checkCodexOrder } from '../../src/home/lib/codex-host/order-check.mjs';
import { evaluateOrder } from '../../src/home/lib/order-evaluation.mjs';
import { withTempTree } from '../temp-tree.mjs';

const SLUG = '2026-02-03_order-check';

function fixture(dir) {
  const cwd = path.join(dir, 'repo');
  execFileSync('git', ['init', '--quiet', cwd]);
  const taskFile = path.join(cwd, 'order.md');
  fs.writeFileSync(taskFile, [
    `order id: ${SLUG}`, `repository: ${cwd}`, `slug: ${SLUG}`, '',
    'Inspect how this repository stores its conventions.', '',
    '## Questions', '', '1. [context-only] Where are the conventions stored?', '',
  ].join('\n'), 'utf8');
  return {
    agent: 'codex-scout', taskFile, cwd, now: new Date(2026, 1, 3, 4, 5, 6), platform: process.platform,
    env: { LLM_BRIDGE_RUNS_ROOT: path.join(dir, 'runs') }, homedir: dir,
  };
}

async function finishedRun(input) {
  const result = await checkCodexOrder(input);
  assert.ok(result.prepared, result.refusal?.text);
  const { runDir, taskHash } = result.prepared;
  const repo = execFileSync('git', ['-C', input.cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({
    agent: input.agent, repo, slug: SLUG, order_id: SLUG, task_hash: taskHash, state: 'finished',
  }), 'utf8');
  fs.writeFileSync(path.join(runDir, 'reply.txt'), 'Saved reply.\n', 'utf8');
  input.now = new Date(2026, 1, 3, 4, 5, 7);
  return runDir;
}

async function assertEvaluationRefusal(input, ruleId) {
  const result = evaluateOrder({ agent: input.agent, taskFilePath: input.taskFile });
  assert.equal(result.ruleId, ruleId);
  assert.deepEqual(await checkCodexOrder(input), { refusal: { text: result.text, action: null } });
}

test('a relative cwd is refused before an unreadable order is checked', () => withTempTree('codex-order-cwd-', async (dir) => {
  const input = fixture(dir);
  const result = await checkCodexOrder({ ...input, cwd: 'relative', taskFile: path.join(dir, 'missing.md') });
  assert.deepEqual(result, { refusal: { text: 'Codex PreToolUse requires an absolute cwd.', action: 'runner-fault' } });
}));

test('an unreadable order keeps the evaluation refusal and its action row', () => withTempTree('codex-order-missing-', async (dir) => {
  const input = fixture(dir);
  input.taskFile = path.join(dir, 'missing.md');
  await assertEvaluationRefusal(input, 'task-file-readable');
}));

test('a malformed header keeps the evaluation refusal and its action row', () => withTempTree('codex-order-header-', async (dir) => {
  const input = fixture(dir);
  fs.writeFileSync(input.taskFile, `order id: ${SLUG}\norder id: ${SLUG}\n\nInspect the repository.\n`, 'utf8');
  await assertEvaluationRefusal(input, 'task-header');
}));

test('a task document error is refused as usage', () => withTempTree('codex-order-body-', async (dir) => {
  const input = fixture(dir);
  fs.writeFileSync(input.taskFile, [
    `order id: ${SLUG}`, `repository: ${input.cwd}`, `slug: ${SLUG}`, '',
    'Inspect the repository.', '', '## Questions', '', 'This line is outside the question list.', '',
  ].join('\n'), 'utf8');
  const evaluation = evaluateOrder({ agent: input.agent, taskFilePath: input.taskFile });
  assert.equal(evaluation.ok, true, evaluation.text);
  assert.match(evaluation.taskDocumentError?.message, /Questions section contains a non-list line/);
  assert.deepEqual(await checkCodexOrder(input), {
    refusal: { text: evaluation.taskDocumentError.message, action: 'usage' },
  });
}));

test('an existing finished run is named in the refusal without creating another run', () => withTempTree('codex-order-finished-', async (dir) => {
  const input = fixture(dir);
  const runDir = await finishedRun(input);
  const { refusal, prepared } = await checkCodexOrder(input);
  assert.equal(prepared, undefined);
  assert.equal(refusal?.action, 'run-in-progress', refusal?.text);
  assert.ok(refusal.text.includes(`An existing run already answers this order: ${runDir}`));
  assert.ok(refusal.text.includes('never waits for or replays a run'));
  assert.ok(refusal.text.includes(`llm-bridge read "${runDir}"`));
  assert.deepEqual(fs.readdirSync(path.dirname(runDir)), [path.basename(runDir)]);
  assert.deepEqual(fs.readdirSync(runDir).sort(), ['reply.txt', 'status.json']);
}));

test('the order refusal takes precedence over an existing run for that order', () => withTempTree('codex-order-precedence-', async (dir) => {
  const input = fixture(dir);
  await finishedRun(input);
  const order = fs.readFileSync(input.taskFile, 'utf8');
  fs.writeFileSync(input.taskFile, `order id: ${SLUG}\n${order}`, 'utf8');
  await assertEvaluationRefusal(input, 'task-header');
}));

test('a valid scout order is prepared without creating the runs root', () => withTempTree('codex-order-prepare-', async (dir) => {
  const input = fixture(dir);
  const { prepared, refusal } = await checkCodexOrder(input);
  assert.ok(prepared, refusal?.text);
  assert.ok(Object.isFrozen(prepared));
  const root = input.env.LLM_BRIDGE_RUNS_ROOT;
  const relative = path.relative(root, prepared.runDir);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), prepared.runDir);
  assert.equal(fs.existsSync(root), false);
}));
