import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { INSTRUCTIONS, resumePrompt } from '../../src/home/lib/runner/prompts.mjs';
import { reserveRecoveryChild } from '../../src/home/lib/runner/recovery-launch.mjs';
import { assembleTaskPrompt } from '../../src/home/lib/runner/task-prompt.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { json, parentRun, patch, put } from './recovery-fixtures.mjs';

const LAUNCHER = new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url).href;
const PREFIX = Buffer.from('## Operator task (verbatim)\n\n', 'utf8');
const BODY = Buffer.concat([
  Buffer.from('\r\n## Task\r\nInspect café.\rInspect café.\r\nWitness ', 'utf8'),
  Buffer.from([0xff]),
  Buffer.from('\r\n## Questions\r\n- What changed?\r- Where?\r\n## Verify\r\nnpm test', 'utf8'),
]);

function fixture() {
  const root = makeTempTree('task-prompt-');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codex-home');
  for (const dir of [repo, home, codexHome]) fs.mkdirSync(dir);
  return { root, repo, home, codexHome, profile: makeAccountProfile() };
}

function orderBytes(repo, body, resumeHeader = '') {
  const header = Buffer.from(`\uFEFFrepository: ${repo}\rorder id: task-prompt-witness\r\n${resumeHeader}`, 'utf8');
  return Buffer.concat([header, body]);
}

function launch(tree, order, { channel = 'file', runs = 'runs' } = {}) {
  const argv = ['--agent', 'codex-scout'];
  if (channel === 'file') {
    const taskFile = path.join(tree.root, 'order.md');
    fs.writeFileSync(taskFile, order);
    argv.push('--task-file', taskFile);
  }
  const source = `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
${launcherProcessMocks({ worker: 'spawn', probe: 'marker' })}
syncBuiltinESMExports();
const { launcher } = await import(${JSON.stringify(LAUNCHER)});
process.exitCode = await launcher(${JSON.stringify(argv)});
`;
  const result = spawnSync(process.execPath, isolatedNodeArgs(tree.profile, ['--input-type=module', '-e', source]), {
    cwd: tree.repo, input: channel === 'stdin' ? order : '', encoding: 'utf8',
    timeout: 10_000, windowsHide: true,
    env: { ...process.env, LLM_BRIDGE_HOME: tree.home, CODEX_HOME: tree.codexHome,
      LLM_BRIDGE_RUNS_ROOT: path.join(tree.root, runs) },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const line = result.stdout.split(/\r?\n/).find((part) => part.startsWith('RUN='));
  assert.ok(line, result.stdout);
  const dir = line.slice(4).split(' order-id=')[0];
  return { dir, prompt: fs.readFileSync(path.join(dir, 'task.md')), worker: json(dir, 'worker.json') };
}

test('D30 records the exact mixed-ending file slice and renders the same bytes from stdin', () => {
  const tree = fixture();
  const order = orderBytes(tree.repo, BODY);
  const fromFile = launch(tree, order);
  const fromStdin = launch(tree, order, { channel: 'stdin', runs: 'piped-runs' });

  const { offset, length, sha256 } = fromFile.worker.task_body;
  assert.equal(offset, PREFIX.length);
  assert.equal(length, BODY.length);
  assert.deepEqual(fromFile.prompt.subarray(0, offset), PREFIX);
  const slice = fromFile.prompt.subarray(offset, offset + length);
  assert.deepEqual(slice, BODY);
  assert.equal(createHash('sha256').update(slice).digest('hex'), sha256);
  assert.deepEqual(fromStdin.prompt, fromFile.prompt);
  assert.equal(fromStdin.worker.task_body, null);

  const suffix = fromFile.prompt.subarray(offset + length).toString('utf8');
  assert.match(suffix, /Answer each generated sub-question ID exactly once, in the listed order\./);
  assert.match(suffix, /The numbered list is authoritative over the operator task’s Questions section\./);
  assert.match(suffix, /Q1[^\n]*What changed\?\n[^\n]*Q2[^\n]*Where\?/);
  assert.match(suffix, /## Instructions for Codex\n\nThe operator task’s Verify section supplies the build role’s verification instruction and grants no additional action to other roles\./);
});

test('D30 keeps the existing prompt wrapper for a plain LF body', () => {
  const { repo, home } = fixture();
  const hostConventionsFile = path.join(home, 'conventions.md');
  fs.writeFileSync(hostConventionsFile, 'Keep the work scoped.', 'utf8');
  const opts = { agent: 'codex-build', scopePatterns: ['src/example.mjs'] };
  const body = Buffer.from('Inspect the example.\nChange one line.', 'utf8');
  const { bytes, offset, length } = assembleTaskPrompt({
    body, opts, scope: null, questions: [], advisorTask: null, priorAdvice: null,
    repoRoot: repo, hostConventionsFile,
  });
  const suffix = `

## Scope (hard boundary)

Only these may be changed:
- src/example.mjs

Do not touch any file outside this list — even if it blocks the work or looks broken.
Put the obstacle in leftovers instead of changing the file. The touched worktree is
checked against this list after the run.

## Conventions

### Host conventions

Keep the work scoped.

## Instructions for Codex

${INSTRUCTIONS['codex-build'](opts)}
`;
  assert.deepEqual(bytes.subarray(0, offset), PREFIX);
  assert.deepEqual(bytes.subarray(offset, offset + length), body);
  assert.deepEqual(bytes.subarray(offset + length), Buffer.from(suffix, 'utf8'));
});

test('D30 manual resume writes the package prompt and null task_body', () => {
  const tree = fixture();
  const original = launch(tree, orderBytes(tree.repo, BODY));
  const thread = randomUUID();
  const kind = 'silent-stall-candidate';
  const { started_at: startedAt } = json(original.dir, 'status.json');
  const stoppedAt = new Date().toISOString();
  patch(original.dir, 'status.json', { state: 'finished' });
  put(original.dir, 'meta.json', {
    agent: 'codex-scout', phase: 'default', status: 'FAIL', result_ok: false, session_id: thread,
    situation: { kind }, stop: { trigger: 'deadline', tree_stop: { state: 'stopped' },
      session: { state: 'observed', last_record_at: stoppedAt } },
  });
  fs.writeFileSync(path.join(original.dir, 'events.jsonl'),
    `${JSON.stringify({ type: 'thread.started', thread_id: thread })}\n`, 'utf8');
  const date = new Date(startedAt);
  const sessionDir = path.join(tree.codexHome, 'sessions', String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'));
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, `rollout-${startedAt.slice(0, 19).replaceAll(':', '-')}-${thread}.jsonl`),
    `${JSON.stringify({ timestamp: stoppedAt, ordinal: 1, type: 'session_meta', payload: { id: thread } })}\n`, 'utf8');

  const order = orderBytes(tree.repo, Buffer.from('\nFinish the failed pass.', 'utf8'),
    `resume: ${path.basename(original.dir)} — finish the same thread\r\n`);
  const resumed = launch(tree, order);
  assert.equal(resumed.worker.resume.thread_id, thread);
  assert.equal(resumed.worker.task_body, null);
  assert.deepEqual(resumed.prompt, Buffer.from(resumePrompt(kind), 'utf8'));
});

test('D30 automatic recovery omits the parent’s task body location from the continuation', async () => {
  const root = makeTempTree('task-prompt-recovery-');
  const options = parentRun(root);
  patch(options.parentDir, 'worker.json', { task_body: { sha256: 'a'.repeat(64), offset: 29, length: 10 } });

  const result = await reserveRecoveryChild(options);
  assert.equal(result.reserved, true);
  assert.equal(json(result.childDir, 'worker.json').task_body, null);
});
