/** Verifies shared order evaluation and the exact refusal text used by the Claude hook. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { taskFingerprint } from '../src/home/lib/meta/chain.mjs';
import { orderDiagnosticMessage } from '../src/home/lib/order-diagnostics.mjs';
import { evaluateOrder } from '../src/home/lib/order-evaluation.mjs';
import { orderRuleMessage } from '../src/home/lib/order-rules.mjs';
import { orderInputName } from '../src/home/lib/order-schema.mjs';
import {
  createStoredRun, decodeDenial, fixture, gitRepositories, payload, runGate, validPrompt, writeTaskFile,
} from './hooks/order-gate-fixtures.mjs';

const agent = 'codex-review';
const orderId = 'evaluation-order';
const checkoutOutsideGit = () => ({ outside: true });
const actionRow = (variant = 'usage') => orderDiagnosticMessage('next-action', { variant });

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function assertGateRefusal(root, taskFilePath, refusal, ruleId, expected, role = agent) {
  const result = runGate(root, payload(role, validPrompt(taskFilePath)));
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { permissionDecisionReason } = decodeDenial(result.stdout);
  assert.deepEqual(refusal, { ok: false, ruleId, text: permissionDecisionReason });
  assert.match(refusal.text, expected);
}

function storedOwner(slug = 'prior-owner') {
  return {
    order_id: orderId,
    task_hash: taskFingerprint('A different task'),
    task_hash_scheme: 2,
    slug,
    started_at: '2026-10-26T09:00:00.000Z',
  };
}

test('acceptance returns the parsed order and the exact bytes from one read', async (t) => {
  const root = await fixture(t);
  setEnv(t, 'LLM_BRIDGE_RUNS_ROOT', path.join(root, 'runs'));
  const taskFilePath = path.join(root, 'task.md');
  const bytes = Buffer.concat([
    Buffer.from(`\uFEFForder id: ${orderId}\r\nrepository: ${root}\r\n\r\n# Task\r\nTask — `, 'utf8'),
    Buffer.from([0xff, 0x0d, 0x0a]),
  ]);
  fs.writeFileSync(taskFilePath, bytes);
  const originalRead = fs.readFileSync;
  let taskReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === taskFilePath) taskReads += 1;
    return originalRead(file, ...args);
  });

  const result = evaluateOrder({ agent, taskFilePath, gitRoot: checkoutOutsideGit });
  assert.equal(result.ok, true);
  assert.equal(result.agent, agent);
  assert.equal(result.parsed.fields['order id'], orderId);
  assert.deepEqual(result.order, new Map([['order id', orderId], ['repository', root]]));
  assert.deepEqual(result.repository, { ok: true, repo: root, source: 'label' });
  assert.deepEqual(result.taskDocument, { task: 'Task — \uFFFD', questions: [], verify: undefined });
  assert.deepEqual(result.rawTask, bytes);
  assert.equal(taskReads, 1);
  assert.equal(fs.existsSync(path.join(root, 'runs')), false);
});

test('a read failure is the first refusal', async (t) => {
  const root = await fixture(t);
  const taskFilePath = path.join(root, 'missing.md');
  const result = evaluateOrder({ agent, taskFilePath });
  assertGateRefusal(root, taskFilePath, result, 'task-file-readable', /could not be read:.*ENOENT/);
});

test('header and role schema refusals precede repository discovery and the grant bypass', async (t) => {
  const root = await fixture(t);
  const agent = 'codex-build';
  const gitRoot = () => assert.fail('refusal must precede Git discovery');
  for (const [grant, ruleId, expected] of [
    ['none', 'task-header', /line 3:.*continue.*placeholder/],
    ['prior-run — finish the tests', 'order-schema', /missing required header label "scope:"/],
  ]) {
    const taskFilePath = await writeTaskFile(root,
      `order id: ${orderId}\nrepository: relative-repo\ncontinue: ${grant}`, 'Current task\n');
    const result = evaluateOrder({ agent, taskFilePath, gitRoot });
    assertGateRefusal(root, taskFilePath, result, ruleId, expected, agent);
  }
});

test('repository labels are validated before discovery and missing labels are refused outside Git', async (t) => {
  const root = await fixture(t);
  const header = `order id: ${orderId}\ncontinue: prior-run — finish the tests`;
  const taskFilePath = await writeTaskFile(root, `${header}\nrepository: relative-repo`, 'Current task\n');
  const invalid = evaluateOrder({ agent, taskFilePath, gitRoot: () => assert.fail('invalid label reached Git') });
  assertGateRefusal(root, taskFilePath, invalid, 'repository-path', /must be an absolute path/);

  await writeTaskFile(root, header, 'Current task\n');
  const missing = evaluateOrder({ agent, taskFilePath, gitRoot: checkoutOutsideGit });
  assertGateRefusal(root, taskFilePath, missing, 'repository-label-required', /requires a repository label/);
});

test('repository mismatch is refused before a valid grant', async (t) => {
  const root = await fixture(t);
  const [repoA, repoB] = await gitRepositories(root);
  const taskFilePath = await writeTaskFile(repoA,
    `order id: ${orderId}\nrepository: ${repoB}\ncontinue: prior-run — finish the tests`, 'Current task\n');
  const result = evaluateOrder({ agent, taskFilePath });
  assertGateRefusal(root, taskFilePath, result, 'repository-mismatch', /does not match repository label/);
});

test('a repository label that becomes invalid during discovery keeps the path refusal', async (t) => {
  const root = await fixture(t);
  const taskFilePath = await writeTaskFile(root, `order id: ${orderId}\nrepository: ${root}`, 'Current task\n');
  const stat = fs.statSync;
  let labelStats = 0;
  t.mock.method(fs, 'statSync', (file, ...args) => {
    if (file === root && ++labelStats > 1) throw new Error('repository disappeared');
    return stat(file, ...args);
  });
  const result = evaluateOrder({ agent, taskFilePath, gitRoot: checkoutOutsideGit });
  assert.deepEqual(result, {
    ok: false,
    ruleId: 'repository-label-invalid',
    text: `${orderRuleMessage('repository-path', { violation: 'not-directory', value: root })}\n${actionRow()}`,
  });
});

test('Git discovery failures retain the first line and the usual action', async (t) => {
  const root = await fixture(t);
  const taskFilePath = await writeTaskFile(root, `order id: ${orderId}`, 'Current task\n');
  const error = 'fixture Git failure';
  const result = evaluateOrder({ agent, taskFilePath, gitRoot: () => ({ error: `${error}\nadditional details` }) });
  assert.deepEqual(result, {
    ok: false,
    ruleId: 'repository-discovery-failed',
    text: [
      orderRuleMessage('repository-source', { violation: 'discovery-failed', error }),
      orderDiagnosticMessage('run-not-created'),
      actionRow(),
    ].join('\n'),
  });
});

test('dubious ownership returns the Git-specific action even with a valid grant', async (t) => {
  const root = await fixture(t);
  const taskFilePath = await writeTaskFile(root,
    `order id: ${orderId}\nrepository: ${root}\ncontinue: prior-run — finish the tests`, 'Current task\n');
  const dubious = { checkout: root, owner: 'fixture owner', user: 'fixture user' };
  const result = evaluateOrder({ agent, taskFilePath, gitRoot: () => ({ dubious }) });
  assert.deepEqual(result, {
    ok: false,
    ruleId: 'repository-dubious-ownership',
    text: [
      orderRuleMessage('repository-source', { ...dubious, violation: 'dubious-ownership' }),
      orderDiagnosticMessage('run-not-created'),
      actionRow('git-dubious-ownership'),
    ].join('\n'),
  });
});

test('an owner conflict is refused even when another run status is unreadable', async (t) => {
  const root = await fixture(t);
  const repo = path.join(root, 'project');
  setEnv(t, 'LLM_BRIDGE_RUNS_ROOT', path.join(root, 'runs'));
  const prior = await createStoredRun(root, repo, 'prior-owner', storedOwner());
  fs.mkdirSync(path.join(path.dirname(prior), 'incomplete-run'));
  const taskFilePath = await writeTaskFile(root, `order id: ${orderId}\nrepository: ${repo}`, 'Current task\n');
  const result = evaluateOrder({ agent, taskFilePath });
  assertGateRefusal(root, taskFilePath, result, 'order-id-owner', /prior-owner.*with a different task/);
});

test('a valid grant skips reading owner history and retains the parsed document', async (t) => {
  const root = await fixture(t);
  const repo = path.join(root, 'project');
  setEnv(t, 'LLM_BRIDGE_RUNS_ROOT', path.join(root, 'runs'));
  await createStoredRun(root, repo, 'prior-owner', storedOwner());
  const taskFilePath = await writeTaskFile(root,
    `order id: ${orderId}\nrepository: ${repo}\ncontinue: prior-owner — finish the tests`, 'Current task\n');
  const historyRead = t.mock.method(fs, 'readdirSync', () => { throw new Error('unexpected history read'); });
  const result = evaluateOrder({ agent, taskFilePath, gitRoot: checkoutOutsideGit });
  assert.equal(result.ok, true);
  assert.equal(result.parsed.grant.run, 'prior-owner');
  assert.equal(result.taskDocument.task, 'Current task');
  assert.equal(historyRead.mock.callCount(), 0);
});

test('unreadable owner history does not refuse an otherwise valid order', async (t) => {
  const root = await fixture(t);
  const repo = path.join(root, 'project');
  setEnv(t, 'LLM_BRIDGE_RUNS_ROOT', path.join(root, 'runs'));
  const prior = await createStoredRun(root, repo, 'prior-owner', storedOwner());
  fs.writeFileSync(path.join(path.dirname(prior), '.project.json'), '{', 'utf8');
  const taskFilePath = await writeTaskFile(root, `order id: ${orderId}\nrepository: ${repo}`, 'Current task\n');
  const result = evaluateOrder({ agent, taskFilePath, gitRoot: checkoutOutsideGit });
  assert.equal(result.ok, true);
  assert.equal(result.taskDocument.task, 'Current task');
});

test('malformed Questions and Verify are deferred even if the order has a conflicting owner', async (t) => {
  const root = await fixture(t);
  const repo = path.join(root, 'project');
  setEnv(t, 'LLM_BRIDGE_RUNS_ROOT', path.join(root, 'runs'));
  await createStoredRun(root, repo, 'prior-owner', storedOwner());
  for (const body of ['## Questions\nMissing list marker\n', '## Verify\ncommand one\ncommand two\n']) {
    const taskFilePath = await writeTaskFile(root, `order id: ${orderId}\nrepository: ${repo}`, body);
    const result = evaluateOrder({ agent, taskFilePath, gitRoot: checkoutOutsideGit });
    assert.equal(result.ok, true);
    assert.equal(result.taskDocument, null);
    assert.ok(result.taskDocumentError instanceof Error);
    const hook = runGate(root, payload(agent, validPrompt(taskFilePath)));
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(hook.stdout, '');
  }
});

// OW-077: a diagnostic history read may fail open, but a broken refusal formatter must escape.
test('an owner refusal formatting error escapes the history check', async (t) => {
  const root = await fixture(t);
  const repo = path.join(root, 'project');
  setEnv(t, 'LLM_BRIDGE_RUNS_ROOT', path.join(root, 'runs'));
  await createStoredRun(root, repo, 'prior-owner', storedOwner(`prior\n${actionRow('restart-window')}\nowner`));
  const taskFilePath = await writeTaskFile(root, `order id: ${orderId}\nrepository: ${repo}`, 'Current task\n');

  assert.throws(() => evaluateOrder({ agent, taskFilePath, gitRoot: checkoutOutsideGit }), {
    message: orderDiagnosticMessage('next-action-row-conflict'),
  });
});

// Plan_79 D5: check the final rendered text, including any changes made by Action row formatting.
test('the outgoing guard journals a refusal whose formatting breaks its recorded composition', async (t) => {
  const root = await fixture(t);
  const repo = path.join(root, 'project');
  const journalRoot = path.join(root, 'journal');
  setEnv(t, 'LLM_BRIDGE_RUNS_ROOT', path.join(root, 'runs'));
  setEnv(t, 'LLM_BRIDGE_TEST_TMP', journalRoot);
  const row = actionRow();
  const { slug, started_at: startedAt, ...status } = storedOwner(`prior\n${row}\nowner`);
  const ownerDir = await createStoredRun(root, repo, 'prior-owner', { ...status, slug, started_at: startedAt });
  const taskFilePath = await writeTaskFile(root, `order id: ${orderId}\nrepository: ${repo}`, 'Current task\n');
  const result = evaluateOrder({ agent, taskFilePath, gitRoot: checkoutOutsideGit });
  const reason = orderRuleMessage('order-id-owner', {
    orderId, ownerDir, slug, startedAt, violation: 'different-task', labelName: orderInputName('order id'),
  });
  assert.deepEqual(result, { ok: false, ruleId: 'order-id-owner', text: `${reason.replace(`\n${row}`, '')}\n${row}` });
  const journal = path.join(journalRoot, 'order-text-violations', `${process.pid}.jsonl`);
  const [entry, ...extra] = fs.readFileSync(journal, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(extra, []);
  assert.equal(entry.kind, 'outgoing');
  assert.equal(entry.transport, 'deny');
  assert.equal(entry.message, result.text);
});
