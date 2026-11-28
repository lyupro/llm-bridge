import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readRecipientAccount } from '../src/home/lib/recipient-app-server.mjs';
import { makeTempTree, removeTempTree } from './temp-tree.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-app-server.mjs', import.meta.url));
const email = 'fake-recipient@example.test';
const planType = 'fake-private-plan';
const workspaceName = 'Fake Private Workspace';
const uuid = 'abcdef12-3456-7890-abcd-ef1234567890';
const stderrBytes = Buffer.byteLength(`Diagnostic for ${email} and ${workspaceName} ✓\n`, 'utf8');
const clientVersion = '0.0.0-test';
const initialize = {
  id: 1, method: 'initialize',
  params: { clientInfo: { name: 'llm-bridge', version: clientVersion }, capabilities: { experimentalApi: true } },
};
const requests = [
  initialize,
  { method: 'initialized', params: {} },
  { id: 2, method: 'account/read', params: { refreshToken: false } },
];

function fake(t, mode, overrides = {}) {
  const cwd = makeTempTree('recipient-app-server-');
  let child;
  let childClosed;
  t.after(async () => {
    // Windows keeps the fixture's working directory locked until the killed process closes.
    child?.ref();
    await childClosed;
    await removeTempTree(cwd);
  });
  const executablePath = path.join(cwd, 'unused-codex');
  const codexHome = overrides.codexHome ?? path.join(cwd, 'codex-home');
  const logPath = path.join(cwd, 'requests.jsonl');
  const env = Object.freeze({
    CODEX_HOME: codexHome,
    FAKE_APP_SERVER_REQUESTS: logPath,
    ...overrides.env,
  });
  const stoppedAt = [];
  const stdinFinishedAt = [];
  const input = {
    executablePath, codexHome, cwd, clientVersion, ...overrides, env,
    spawnChild(command, args, options) {
      assert.equal(command, executablePath);
      assert.deepEqual(args, ['app-server']);
      assert.deepEqual(options, {
        cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
      assert.equal(options.env, env);
      child = spawn(process.execPath, [fixture, mode], options);
      childClosed = new Promise((resolve) => child.once('close', resolve));
      child.stdin.once('finish', () => stdinFinishedAt.push(performance.now()));
      return child;
    },
    stopChild(child) {
      stoppedAt.push(performance.now());
      child.kill();
    },
  };
  const readRequests = () => readFileSync(logPath, 'utf8').trimEnd().split('\n').map(JSON.parse);
  return { input, readRequests, stoppedAt, stdinFinishedAt };
}

function refusal(kind, rpcCode) {
  return (error) => {
    assert.equal(error.code, `ERECIPIENTAPP_${kind}`);
    assert.equal(error.rpcCode, rpcCode);
    assert.equal(error.cause, undefined);
    for (const sensitive of [email, planType, workspaceName]) {
      assert.ok(!error.message.includes(sensitive));
    }
    return true;
  };
}

const chatgpt = {
  status: 'chatgpt', workspace_uuid: uuid, plan_type: planType, workspace_name: workspaceName, email,
};

for (const [mode, expected] of [
  ['ok', chatgpt],
  ['ok-uppercase-uuid', chatgpt],
  ['signed-out', { status: 'signed-out' }],
  ['api-key', { status: 'not-chatgpt', account_type: 'apiKey' }],
  ['no-workspace', { status: 'no-workspace' }],
  ['routing-absent', { status: 'no-workspace' }],
  ['null-email', { ...chatgpt, email: null }],
  ['non-uuid', { status: 'workspace-unrecognized' }],
  ['server-request', chatgpt],
]) {
  test(`reads a frozen account snapshot in mode ${mode}`, async (t) => {
    const { input, readRequests, stoppedAt } = fake(t, mode);
    const result = await readRecipientAccount(input);
    assert.deepEqual(result, { ...expected, codex_home: input.codexHome, stderr_bytes: stderrBytes });
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(stoppedAt, []);
    const expectedRequests = mode === 'server-request'
      ? [...requests, { id: 2, error: { code: -32601, message: 'Method not found' } }]
      : requests;
    assert.deepEqual(readRequests(), expectedRequests);
  });
}

test('compares normalized paths using the platform case rules and preserves the reported path', async (t) => {
  const windows = process.platform === 'win32';
  const codexHome = windows ? 'C:\\Profiles\\Codex\\dedicated' : '/profiles/codex/dedicated';
  const reportedHome = windows ? 'c:/profiles/codex/./DEDICATED/' : '/profiles/codex/./dedicated/';
  const { input, readRequests } = fake(t, 'ok', {
    codexHome, env: { FAKE_APP_SERVER_REPORTED_HOME: reportedHome },
  });
  assert.equal((await readRecipientAccount(input)).codex_home, reportedHome);
  assert.deepEqual(readRequests(), requests);
});

for (const [mode, kind, rpcCode, expectedRequests] of [
  ['wrong-home', 'HOME', undefined, [initialize]],
  ['rpc-error', 'RPC', -32001, requests],
  ['malformed', 'PROTOCOL', undefined, [initialize]],
  ['long-line', 'PROTOCOL', undefined, [initialize]],
  ['missing-response', 'PROTOCOL', undefined, [initialize]],
  ['bad-shape', 'SHAPE', undefined, requests],
  ['exit-early', 'EXIT', undefined, [initialize]],
]) {
  test(`refuses safely in mode ${mode}`, async (t) => {
    const { input, readRequests, stoppedAt } = fake(t, mode);
    await assert.rejects(readRecipientAccount(input), refusal(kind, rpcCode));
    assert.deepEqual(readRequests(), expectedRequests);
    assert.equal(stoppedAt.length, mode === 'exit-early' ? 0 : 1);
  });
}

test('stops an unanswered account read once when the overall deadline passes', async (t) => {
  const { input, readRequests, stoppedAt } = fake(t, 'hang', { timeoutMs: 500 });
  await assert.rejects(readRecipientAccount(input), refusal('TIMEOUT'));
  assert.deepEqual(readRequests(), requests);
  assert.equal(stoppedAt.length, 1);
});

test('returns the answer and stops a server that ignores EOF after the grace period', async (t) => {
  const exitGraceMs = 200;
  const { input, readRequests, stoppedAt, stdinFinishedAt } = fake(t, 'ignore-eof', { exitGraceMs });
  const result = await readRecipientAccount(input);
  assert.deepEqual(result, { ...chatgpt, codex_home: input.codexHome, stderr_bytes: stderrBytes });
  assert.deepEqual(readRequests(), requests);
  assert.equal(stoppedAt.length, 1);
  assert.equal(stdinFinishedAt.length, 1);
  assert.ok(stoppedAt[0] - stdinFinishedAt[0] >= exitGraceMs - 10);
});

test('includes the exit grace in the overall deadline', async (t) => {
  const { input, readRequests, stoppedAt } = fake(t, 'ignore-eof', { timeoutMs: 500, exitGraceMs: 5_000 });
  await assert.rejects(readRecipientAccount(input), refusal('TIMEOUT'));
  assert.deepEqual(readRequests(), requests);
  assert.equal(stoppedAt.length, 1);
});

test('refuses invalid input before spawning', async (t) => {
  const { input } = fake(t, 'ok');
  let spawned = 0;
  input.spawnChild = () => { spawned += 1; };
  for (const overrides of [
    { executablePath: 'relative' }, { cwd: 'relative' },
    { codexHome: 'relative', env: { CODEX_HOME: 'relative' } },
    { env: null }, { env: { CODEX_HOME: `${input.codexHome}x` } },
    { clientVersion: '' }, { timeoutMs: 0 }, { exitGraceMs: -1 },
    { spawnChild: null }, { stopChild: null }, { platform: null },
  ]) {
    await assert.rejects(readRecipientAccount({ ...input, ...overrides }), refusal('INPUT'));
  }
  await assert.rejects(readRecipientAccount(), refusal('INPUT'));
  assert.equal(spawned, 0);
});

test('reports sync and async spawn failures with a fixed diagnostic', async (t) => {
  const { input, stoppedAt } = fake(t, 'ok');
  for (const spawnChild of [
    () => { throw new Error(`${email} ${workspaceName}`); },
    spawn, // The test executable path does not exist.
  ]) {
    await assert.rejects(readRecipientAccount({ ...input, spawnChild }), refusal('SPAWN'));
  }
  assert.deepEqual(stoppedAt, []);
});

test('the reader has no direct network imports', () => {
  const source = readFileSync(new URL('../src/home/lib/recipient-app-server.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /['"]node:(?:net|https?)['"]/);
});
