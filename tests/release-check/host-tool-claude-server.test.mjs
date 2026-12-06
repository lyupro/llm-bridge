/** Verifies the Plan_84 D6 MCP fixture offline against a stub CLI. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ORDER_AGENTS } from '../../src/home/lib/order-schema.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const plugin = new URL('../../scripts/release-check/host-tool-claude/', import.meta.url);
const server = fileURLToPath(new URL('server.mjs', plugin));
const stub = fileURLToPath(new URL('./fixtures/host-tool-claude/stub-cli.mjs', import.meta.url));
const expectedBytes = Buffer.from('Grüße\r\nПривет\r\n', 'utf8');
const validOrder = 'order id: plan84-probe-offline\nscope: src/home/**\n\nInspect the order.\n';

function setup(order = validOrder, filename = 'task with spaces.md') {
  const cwd = makeTempTree('host-tool-project-');
  const capture = makeTempTree('host-tool-capture-');
  const taskFile = path.join(cwd, filename);
  const witness = path.join(cwd, 'stub-argv.jsonl');
  const env = {
    ...process.env,
    HOST_TOOL_PROBE_CLI: stub,
    HOST_TOOL_PROBE_CAPTURE_DIR: capture,
    HOST_TOOL_STUB_ARGV: witness,
  };
  delete env.HOST_TOOL_STUB_RELEASE;
  delete env.HOST_TOOL_STUB_EXIT_CODE;
  writeFileSync(taskFile, `repository: ${cwd}\n${order}`, 'utf8');
  return { cwd, capture, taskFile, witness, env };
}

const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const call = (taskFile, role = 'codex-build', id = 1) => rpc(id, 'tools/call', {
  name: 'run', arguments: { role, task_file: taskFile },
});
const ndjson = (messages) => messages.map((message) => `${JSON.stringify(message)}\n`).join('');
const parseLines = (text) => text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

function exchange({ cwd, env }, ...requests) {
  const result = spawnSync(process.execPath, [server], {
    cwd, env, input: ndjson(requests), encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const responses = parseLines(result.stdout);
  assert.deepEqual(responses.map(({ jsonrpc, id }) => ({ jsonrpc, id })),
    requests.filter(({ id }) => id !== undefined).map(({ jsonrpc, id }) => ({ jsonrpc, id })));
  return responses.map((response) => response.result);
}

const launches = ({ capture }) => path.join(capture, 'launches.jsonl');
const readLines = (file) => parseLines(readFileSync(file, 'utf8'));
const attempts = ({ capture }) => readdirSync(capture, { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map(({ name }) => path.join(capture, name));
const expectedArgv = (taskFile) => ['run', '--agent', 'codex-build', '--task-file', taskFile];

test('the Claude plugin registers exactly one stdio MCP server named bridge', () => {
  const manifest = JSON.parse(readFileSync(new URL('.claude-plugin/plugin.json', plugin), 'utf8'));
  assert.equal(manifest.name, 'llm-bridge-probe');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.description);
  assert.deepEqual(JSON.parse(readFileSync(new URL('.mcp.json', plugin), 'utf8')), {
    mcpServers: {
      bridge: { type: 'stdio', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.mjs'] },
    },
  });
  assert.ok(existsSync(server));
});

test('initialize and tools/list advertise just the run tool', () => {
  const protocolVersion = '2024-11-05';
  const [init, list] = exchange(setup(),
    rpc(1, 'initialize', { protocolVersion }),
    rpc(undefined, 'notifications/initialized'),
    rpc(2, 'tools/list'));
  assert.equal(init.protocolVersion, protocolVersion);
  assert.deepEqual(init.capabilities, { tools: {} });
  assert.equal(init.serverInfo.name, 'llm-bridge-probe');
  assert.deepEqual(list.tools.map(({ name }) => name), ['run']);
  const { type, properties, required } = list.tools[0].inputSchema;
  assert.equal(type, 'object');
  assert.deepEqual(Object.keys(properties), ['role', 'task_file']);
  assert.deepEqual(properties.role, { type: 'string', enum: ORDER_AGENTS });
  assert.equal(properties.task_file.type, 'string');
  assert.deepEqual(required, ['role', 'task_file']);
});

test('an accepted order launches once with the exact spaced argv and returns only verbatim stdout', () => {
  const fixture = setup();
  const { cwd, taskFile, witness } = fixture;
  const [result] = exchange(fixture, call(taskFile));
  assert.deepEqual(result, { isError: false, content: [{ type: 'text', text: expectedBytes.toString('utf8') }] });
  const argv = expectedArgv(taskFile);
  assert.deepEqual(readLines(witness), [argv]);
  assert.deepEqual(readLines(launches(fixture)), [{ argv, cwd, exitCode: 0 }]);
  const dirs = attempts(fixture);
  assert.equal(dirs.length, 1);
  assert.deepEqual(readFileSync(path.join(dirs[0], 'stdout.txt')), expectedBytes);
  assert.deepEqual(readFileSync(path.join(dirs[0], 'stderr.txt')), Buffer.from('stub stderr\r\n', 'utf8'));
});

test('each call gets a distinct capture directory and a nonzero exit preserves stdout', () => {
  const fixture = setup();
  fixture.env.HOST_TOOL_STUB_EXIT_CODE = '7';
  const callResult = { isError: true, content: [{ type: 'text', text: expectedBytes.toString('utf8') }] };
  assert.deepEqual(exchange(fixture, call(fixture.taskFile), call(fixture.taskFile, 'codex-build', 2)),
    [callResult, callResult]);
  assert.equal(attempts(fixture).length, 2);
  const argv = expectedArgv(fixture.taskFile);
  assert.deepEqual(readLines(fixture.witness), [argv, argv]);
  assert.deepEqual(readLines(launches(fixture)), Array(2).fill({ argv, cwd: fixture.cwd, exitCode: 7 }));
});

function assertRefusal(fixture, request, reason) {
  const [result] = exchange(fixture, request);
  assert.equal(result.isError, true);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  assert.match(result.content[0].text, reason);
  const launchLog = launches(fixture);
  if (existsSync(launchLog)) assert.deepEqual(readLines(launchLog), []);
  assert.equal(existsSync(fixture.witness), false);
  for (const dir of attempts(fixture)) assert.equal(existsSync(path.join(dir, 'stdout.txt')), false);
}

test('a malformed order at a valid path returns the runner refusal before any CLI launch', () => {
  const fixture = setup(validOrder.replace('scope: src/home/**\n', ''));
  assertRefusal(fixture, call(fixture.taskFile), /scope:[\s\S]*Action:/);
});

test('an empty order body is refused by the runner document reader', () => {
  const fixture = setup(validOrder.replace('Inspect the order.\n', ''));
  assertRefusal(fixture, call(fixture.taskFile), /^task file from --task-file is empty:[\s\S]*Action:/);
});

test('an unknown role is refused before any CLI launch', () => {
  const fixture = setup();
  assertRefusal(fixture, call(fixture.taskFile, 'codex-unknown'), /Unknown dispatcher role/);
});

test('a relative path is refused even when the file exists', () => {
  const fixture = setup();
  assertRefusal(fixture, call(path.basename(fixture.taskFile)), /absolute path/);
});

test('a missing file or directory passed as task_file is refused', () => {
  const fixture = setup();
  assertRefusal(fixture, call(path.join(fixture.cwd, 'missing.md')), /existing file/);
  assertRefusal(fixture, call(fixture.cwd), /existing file/);
});

test('the capture directory must be set and already exist', () => {
  const fixture = setup();
  delete fixture.env.HOST_TOOL_PROBE_CAPTURE_DIR;
  assertRefusal(fixture, call(fixture.taskFile), /HOST_TOOL_PROBE_CAPTURE_DIR.*existing directory/);
  fixture.env.HOST_TOOL_PROBE_CAPTURE_DIR = path.join(fixture.capture, 'missing');
  assertRefusal(fixture, call(fixture.taskFile), /HOST_TOOL_PROBE_CAPTURE_DIR.*existing directory/);
  assert.equal(existsSync(fixture.env.HOST_TOOL_PROBE_CAPTURE_DIR), false);
  fixture.env.HOST_TOOL_PROBE_CAPTURE_DIR = fixture.taskFile;
  assertRefusal(fixture, call(fixture.taskFile), /HOST_TOOL_PROBE_CAPTURE_DIR.*existing directory/);
});

if (process.platform === 'win32') {
  test('a percent sign in a Windows task path is refused before any CLI launch', () => {
    const fixture = setup(validOrder, 'task %PATH%.md');
    assertRefusal(fixture, call(fixture.taskFile), /unsafe for cmd\.exe/);
  });
}

async function waitForFile(file) {
  const deadline = Date.now() + 5_000;
  while (!existsSync(file)) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${file}`);
    await wait(25);
  }
}

test('the detached CLI and launch witness finish after the MCP server is terminated', async () => {
  const fixture = setup();
  const { cwd, env, taskFile, witness } = fixture;
  const release = path.join(cwd, 'release-stub');
  env.HOST_TOOL_STUB_RELEASE = release;
  const child = spawn(process.execPath, [server], { cwd, env, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(child, 'exit');
  child.stdin.end(ndjson([call(taskFile)]));
  try {
    await waitForFile(witness);
    assert.equal(child.kill(), true);
    await exited;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    writeFileSync(release, '', 'utf8');
  }
  const dirs = attempts(fixture);
  assert.equal(dirs.length, 1);
  await waitForFile(path.join(dirs[0], 'result.json'));
  assert.deepEqual(readFileSync(path.join(dirs[0], 'stdout.txt')), expectedBytes);
  assert.deepEqual(readLines(launches(fixture)), [{ argv: expectedArgv(taskFile), cwd, exitCode: 0 }]);
});
