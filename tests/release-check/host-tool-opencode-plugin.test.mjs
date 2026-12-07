/** Verifies the Plan_84 D7 plugin with a fake OpenCode context and the D6 stub CLI. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import plugin from '../../scripts/release-check/host-tool-opencode/index.js';
import { resolveCommandOnPath } from '../../src/home/lib/command-path.mjs';
import { ORDER_AGENTS } from '../../src/home/lib/order-schema.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const stub = fileURLToPath(new URL('./fixtures/host-tool-claude/stub-cli.mjs', import.meta.url));
const expectedBytes = Buffer.from('Grüße\r\nПривет\r\n', 'utf8');
const validOrder = 'order id: plan84-probe-offline\nscope: src/home/**\n\nInspect the order.\n';

async function register() {
  const tools = [];
  const hooks = [];
  await plugin.setup({
    tool: {
      async transform(edit) { edit({ add: (tool) => tools.push(tool) }); },
      async hook(name, handler) { hooks.push({ name, handler }); },
    },
  });
  return { tools, hooks };
}

function setEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function fixture(t, { order = validOrder, filename = 'task with spaces.md', env } = {}) {
  const project = makeTempTree('host-tool-opencode-project-');
  const capture = makeTempTree('host-tool-opencode-capture-');
  const taskFile = path.join(project, filename);
  const stubArgv = path.join(project, 'stub-argv.jsonl');
  const launches = path.join(capture, 'launches.jsonl');
  writeFileSync(taskFile, `repository: ${project}\n${order}`, 'utf8');
  writeFileSync(launches, '', 'utf8');
  setEnv(t, {
    HOST_TOOL_PROBE_CAPTURE_DIR: capture,
    HOST_TOOL_PROBE_CLI: stub,
    HOST_TOOL_PROBE_DENY_WITNESS: undefined,
    HOST_TOOL_PROBE_NODE: process.execPath,
    HOST_TOOL_STUB_ARGV: stubArgv,
    HOST_TOOL_STUB_EXIT_CODE: undefined,
    HOST_TOOL_STUB_RELEASE: undefined,
    ...env,
  });
  const { tools: [run] } = await register();
  return { project, capture, taskFile, stubArgv, launches, run };
}

const readLines = (file) => readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean)
  .map((line) => JSON.parse(line));
const expectedArgv = (taskFile) => ['run', '--agent', 'codex-build', '--task-file', taskFile];
const input = (taskFile, role = 'codex-build') => ({ role, task_file: taskFile });

test('registers exactly one direct run tool with the order schema and no default hook', async (t) => {
  setEnv(t, { HOST_TOOL_PROBE_CAPTURE_DIR: undefined, HOST_TOOL_PROBE_DENY_WITNESS: undefined });
  const { tools, hooks } = await register();
  assert.equal(plugin.id, 'plan84.probe');
  assert.deepEqual(tools.map(({ name }) => name), ['run']);
  assert.deepEqual(tools[0].input, {
    type: 'object',
    properties: {
      role: { type: 'string', enum: ORDER_AGENTS },
      task_file: { type: 'string' },
    },
    required: ['role', 'task_file'],
    additionalProperties: false,
  });
  assert.deepEqual(tools[0].options, { codemode: false });
  assert.deepEqual(hooks, []);
});

test('writes one independent host witness before registering the tool', async (t) => {
  const capture = makeTempTree('host-tool-opencode-host-witness-');
  const file = path.join(capture, 'pids.jsonl');
  const prior = '{"role":"attempt","pid":123}\n';
  writeFileSync(file, prior, 'utf8');
  setEnv(t, { HOST_TOOL_PROBE_CAPTURE_DIR: capture, HOST_TOOL_PROBE_DENY_WITNESS: undefined });
  const expected = prior + JSON.stringify({ role: 'host', pid: process.pid, argv: process.argv }) + '\n';
  await plugin.setup({
    tool: {
      async transform(edit) {
        assert.equal(readFileSync(file, 'utf8'), expected);
        edit({ add() {} });
      },
    },
  });
  assert.equal(readFileSync(file, 'utf8'), expected);
});

test('registers without writing a host witness when capture is unset', async (t) => {
  const { capture } = await fixture(t, { env: { HOST_TOOL_PROBE_CAPTURE_DIR: undefined } });
  assert.equal(existsSync(path.join(capture, 'pids.jsonl')), false);
});

test('uses the Node override to launch once with exact spaced argv and preserve stdout bytes', async (t) => {
  // The D6 order checker still needs Git when D7 resolves Node through the override.
  const git = resolveCommandOnPath('git');
  assert.ok(git, 'The order checker requires Git on PATH.');
  const { capture, taskFile, stubArgv, launches, run } = await fixture(t, { env: { PATH: path.dirname(git) } });
  const result = await run.execute(input(taskFile));
  assert.deepEqual(result, { content: expectedBytes.toString('utf8') });
  const argv = expectedArgv(taskFile);
  assert.deepEqual(readLines(stubArgv), [argv]);
  assert.deepEqual(readLines(launches), [{ argv, cwd: process.cwd(), exitCode: 0 }]);
  const attempts = readdirSync(capture).filter((entry) => entry.startsWith('attempt-'));
  assert.equal(attempts.length, 1);
  assert.deepEqual(readFileSync(path.join(capture, attempts[0], 'stdout.txt')), expectedBytes);
});

test('resolves Node on PATH when no override is set', async (t) => {
  const searchPath = [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter);
  const env = { HOST_TOOL_PROBE_NODE: undefined, PATH: searchPath };
  const { run, taskFile, stubArgv } = await fixture(t, { env });
  assert.deepEqual(await run.execute(input(taskFile)), { content: expectedBytes.toString('utf8') });
  assert.deepEqual(readLines(stubArgv), [expectedArgv(taskFile)]);
});

async function assertRefusal({ run, launches, stubArgv }, args, reason) {
  await assert.rejects(run.execute(args), reason);
  assert.deepEqual(readLines(launches), []);
  assert.equal(existsSync(stubArgv), false);
}

test('refuses a malformed order at an existing absolute path before launching the CLI', async (t) => {
  const probe = await fixture(t, { order: validOrder.replace('scope: src/home/**\n', '') });
  await assertRefusal(probe, input(probe.taskFile), /scope:[\s\S]*Action:/);
});

test('refuses an unknown role, a relative path, a missing file and a directory before launch', async (t) => {
  const probe = await fixture(t);
  await assertRefusal(probe, input(probe.taskFile, 'codex-unknown'), /Unknown dispatcher role/);
  await assertRefusal(probe, input(path.basename(probe.taskFile)), /absolute path/);
  await assertRefusal(probe, input(path.join(probe.project, 'missing.md')), /existing file/);
  await assertRefusal(probe, input(probe.project), /existing file/);
});

test('refuses an unset or missing capture directory before launch', async (t) => {
  const probe = await fixture(t);
  const missing = path.join(probe.capture, 'missing');
  delete process.env.HOST_TOOL_PROBE_CAPTURE_DIR;
  await assertRefusal(probe, input(probe.taskFile), /HOST_TOOL_PROBE_CAPTURE_DIR.*existing directory/);
  process.env.HOST_TOOL_PROBE_CAPTURE_DIR = missing;
  await assertRefusal(probe, input(probe.taskFile), /HOST_TOOL_PROBE_CAPTURE_DIR.*existing directory/);
  assert.equal(existsSync(missing), false);
});

if (process.platform === 'win32') {
  test('refuses a Windows path with a percent sign before launch', async (t) => {
    const probe = await fixture(t, { filename: 'task %PATH%.md' });
    await assertRefusal(probe, input(probe.taskFile), /unsafe for cmd\.exe/);
  });
}

test('reports missing Node without falling back to the host executable', async (t) => {
  const env = { HOST_TOOL_PROBE_NODE: undefined, PATH: '' };
  const probe = await fixture(t, { env });
  await assertRefusal(probe, input(probe.taskFile), /Node was not found on PATH/);
});

test('reports a worker spawn failure as a tool error before CLI launch', async (t) => {
  const node = path.join(makeTempTree('host-tool-opencode-node-'), 'missing-node');
  const probe = await fixture(t, { env: { HOST_TOOL_PROBE_NODE: node } });
  await assertRefusal(probe, input(probe.taskFile), { code: 'ENOENT' });
});

test('reports a nonzero CLI exit as a tool error even when stdout was emitted', async (t) => {
  const { run, taskFile, launches } = await fixture(t, { env: { HOST_TOOL_STUB_EXIT_CODE: '7' } });
  await assert.rejects(run.execute(input(taskFile)), {
    message: `The llm-bridge CLI exited with 7.\n${expectedBytes.toString('utf8')}`,
  });
  assert.deepEqual(readLines(launches), [{ argv: expectedArgv(taskFile), cwd: process.cwd(), exitCode: 7 }]);
});

test('the enabled before hook writes the event call ID and denies only run', async (t) => {
  const witness = path.join(makeTempTree('host-tool-opencode-deny-'), 'deny.jsonl');
  setEnv(t, { HOST_TOOL_PROBE_DENY_WITNESS: witness });
  const { hooks } = await register();
  assert.deepEqual(hooks.map(({ name }) => name), ['execute.before']);
  const [{ handler }] = hooks;
  const event = { tool: 'run', id: 'call_probe', sessionID: 'ses_probe', messageID: 'msg_probe' };
  assert.equal(await handler({ ...event, tool: 'read' }), undefined);
  assert.equal(existsSync(witness), false);
  await assert.rejects(async () => handler(event), { message: 'Plan_84 probe denied by execute.before.' });
  assert.equal(readFileSync(witness, 'utf8'), '{"tool":"run","id":"call_probe"}\n');
});
