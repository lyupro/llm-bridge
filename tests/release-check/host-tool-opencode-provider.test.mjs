/** Verifies the Plan_84 D9 provider over loopback HTTP. */
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { Server } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import {
  startScriptedProvider, writeRehearsalConfig,
} from '../../scripts/release-check/host-tool-opencode-provider.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const toolArguments = { role: 'codex-build', task_file: 'C:/rehearsal/D9 Prüfe.md' };
const finalText = 'D9 complete ✓';
const toolContent = 'S4a tool result';
const offeredTool = (name) => ({
  type: 'function',
  function: {
    name,
    parameters: {
      type: 'object',
      properties: { role: { type: 'string' }, task_file: { type: 'string' } },
      required: ['role', 'task_file'],
    },
  },
});
const firstTurn = {
  model: 'probe', stream: true, messages: [{ role: 'user', content: 'Run the probe.' }],
  tools: [offeredTool('run')],
};
const titleTurn = {
  model: 'probe', stream: true, stream_options: { include_usage: true },
  messages: [
    { role: 'system', content: 'You name conversations so the user can find them later in a list of past sessions.' },
    { role: 'user', content: 'Here is the first message of the conversation:\n\nRun the probe.\n\nReply with only the title.' },
  ],
};

function continuation(assistantId = 'call_1', resultId = assistantId, toolName = 'run') {
  return {
    ...firstTurn,
    messages: [
      ...firstTurn.messages,
      { role: 'assistant', tool_calls: [{
        id: assistantId, type: 'function', function: { name: toolName, arguments: JSON.stringify(toolArguments) },
      }] },
      { role: 'tool', tool_call_id: resultId, content: toolContent },
    ],
  };
}

async function setup(t, overrides) {
  const provider = await startScriptedProvider({ toolArguments, finalText, ...overrides });
  t.after(() => provider.close());
  return provider;
}

function request(provider, body, { route = '/chat/completions', method = 'POST', headers } = {}) {
  return fetch(`${provider.baseURL}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
}

async function readSse(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const records = (await response.text()).split('\n\n');
  assert.equal(records.pop(), '');
  assert.equal(records.pop(), 'data: [DONE]');
  return records.map((record) => {
    assert.match(record, /^data: [^\n]+$/);
    return JSON.parse(record.slice('data: '.length));
  });
}

const chunk = (delta, finishReason) => ({
  choices: [{ index: 0, delta, ...(finishReason ? { finish_reason: finishReason } : {}) }],
});

test('binds only numeric IPv4 loopback on a system-assigned port', async (t) => {
  const listen = t.mock.method(Server.prototype, 'listen');
  const provider = await setup(t);
  assert.equal(listen.mock.callCount(), 1);
  const [{ arguments: bind, this: server }] = listen.mock.calls;
  assert.deepEqual(bind, [0, '127.0.0.1']);
  assert.deepEqual(server.address(), { address: '127.0.0.1', family: 'IPv4', port: provider.port });
  assert.ok(provider.port > 0);
  assert.equal(provider.baseURL, `http://127.0.0.1:${provider.port}/v1`);
  assert.equal((await readSse(await request(provider, firstTurn))).length, 3);
});

test('streams the S4a run call in the exact Q4 chunks', async (t) => {
  const provider = await setup(t);
  assert.deepEqual(await readSse(await request(provider, firstTurn)), [
    chunk({ tool_calls: [{
      index: 0, id: 'call_1', type: 'function', function: { name: 'run', arguments: '' },
    }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(toolArguments) } }] }),
    chunk({}, 'tool_calls'),
  ]);
  assert.equal(provider.requests[0].kind, 'tool-call');
});

test('streams and records the OpenCode title request with default and custom text', async (t) => {
  for (const [options, title] of [[{}, 'Plan84 rehearsal'], [{ titleText: 'Custom rehearsal' }, 'Custom rehearsal']]) {
    const provider = await setup(t, options);
    assert.deepEqual(await readSse(await request(provider, titleTurn)), [
      chunk({ content: title }), chunk({}, 'stop'),
    ]);
    assert.deepEqual(provider.requests, [{
      method: 'POST', path: '/v1/chat/completions', authorizationPresent: false, body: titleTurn, kind: 'title',
    }]);
  }
});

test('streams final text after a matching assistant call and records the tool result', async (t) => {
  const provider = await setup(t, { toolName: 'run-custom', callId: 'call-d9' });
  const [nameChunk] = await readSse(await request(provider, { ...firstTurn, tools: [offeredTool('run-custom')] }));
  assert.deepEqual(nameChunk, chunk({ tool_calls: [{
    index: 0, id: 'call-d9', type: 'function', function: { name: 'run-custom', arguments: '' },
  }] }));
  const body = continuation('call-d9', 'call-d9', 'run-custom');
  assert.deepEqual(await readSse(await request(provider, body)), [
    chunk({ content: finalText }), chunk({}, 'stop'),
  ]);
  assert.deepEqual(provider.requests[1], {
    method: 'POST', path: '/v1/chat/completions', authorizationPresent: false, body, kind: 'continuation', toolContent,
  });
});

test('rejects a catalog without the scripted function and records missing-tool', async (t) => {
  const provider = await setup(t);
  const response = await request(provider, {
    ...firstTurn, tools: [offeredTool('different-tool'), { ...offeredTool('run'), type: 'other' }],
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: { code: 'missing-tool' } });
  assert.equal(provider.requests[0].kind, 'mismatch');
  assert.equal(provider.requests[0].mismatch, 'missing-tool');
});

test('rejects missing tool catalogs outside the OpenCode title request shape', async (t) => {
  const provider = await setup(t);
  for (const body of [
    { model: firstTurn.model, stream: true, messages: firstTurn.messages },
    { ...titleTurn, tools: [] },
    { ...titleTurn, messages: [{ role: 'system', content: 'Run tools.' }, ...titleTurn.messages] },
  ]) {
    const response = await request(provider, body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: { code: 'missing-tool' } });
    assert.equal(provider.requests.at(-1).kind, 'mismatch');
    assert.equal(provider.requests.at(-1).mismatch, 'missing-tool');
  }
});

test('rejects unrelated tool results and malformed message lists', async (t) => {
  const provider = await setup(t);
  const missingAssistant = { ...firstTurn, messages: [continuation().messages.at(-1)] };
  const titleWithToolResult = { ...titleTurn, messages: [...titleTurn.messages, continuation().messages.at(-1)] };
  for (const body of [continuation('call_1', 'wrong'), continuation('wrong', 'call_1'),
    missingAssistant, titleWithToolResult, { ...firstTurn, messages: {} }]) {
    const response = await request(provider, body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: { code: 'unexpected-request' } });
    assert.equal(provider.requests.at(-1).kind, 'mismatch');
    assert.equal(provider.requests.at(-1).mismatch, 'unexpected-request');
  }
});

test('records wrong methods and paths and rejects non-JSON bodies', async (t) => {
  const provider = await setup(t);
  for (const [body, options, status] of [
    [firstTurn, { route: '/wrong' }, 404],
    [firstTurn, { method: 'PUT' }, 404],
    ['broken JSON', {}, 400],
  ]) {
    const response = await request(provider, body, options);
    assert.equal(response.status, status);
    await response.json();
  }
  assert.deepEqual(provider.requests, [
    { method: 'POST', path: '/v1/wrong', authorizationPresent: false, body: firstTurn, kind: 'mismatch' },
    { method: 'PUT', path: '/v1/chat/completions', authorizationPresent: false, body: firstTurn, kind: 'mismatch' },
    { method: 'POST', path: '/v1/chat/completions', authorizationPresent: false, body: null,
      kind: 'mismatch', mismatch: 'invalid-json' },
  ]);
});

test('hang mode leaves the continuation open until close ends it', async (t) => {
  const provider = await setup(t, { mode: 'hang' });
  const first = await readSse(await request(provider, firstTurn));
  assert.deepEqual(first.at(-1), chunk({}, 'tool_calls'));
  const response = await request(provider, continuation());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(provider.requests[1].toolContent, toolContent);
  const body = response.text();
  assert.equal(await Promise.race([body.then(() => 'ended'), wait(50, 'open')]), 'open');
  await provider.close();
  assert.equal(await body, '');
  await assert.rejects(request(provider, firstTurn), (error) => error.cause?.code === 'ECONNREFUSED');
});

test('records only the presence of authorization', async (t) => {
  const provider = await setup(t);
  const authorization = 'Bearer private-witness-never-recorded';
  await readSse(await request(provider, firstTurn, { headers: { Authorization: authorization } }));
  await readSse(await request(provider, continuation()));
  assert.deepEqual(provider.requests.map((record) => record.authorizationPresent), [true, false]);
  assert.ok(!JSON.stringify(provider.requests).includes('private-witness-never-recorded'));
});

test('writes the bundled provider config and returns the explicit model selector', async (t) => {
  const dir = makeTempTree('host-tool-opencode-config-');
  const { baseURL } = await setup(t);
  const config = await writeRehearsalConfig(dir, { baseURL, providerId: 'plan84', modelId: 'probe-1' });
  assert.deepEqual(config, { configPath: path.join(dir, 'opencode.json'), model: 'plan84/probe-1' });
  assert.deepEqual(JSON.parse(await readFile(config.configPath, 'utf8')), {
    provider: {
      plan84: {
        npm: '@ai-sdk/openai-compatible', options: { baseURL, apiKey: 'dummy' },
        models: { 'probe-1': { name: 'probe-1', tool_call: true } },
      },
    },
    share: 'disabled', autoupdate: false,
  });
});

test('rejects invalid provider and model IDs before writing a config', async () => {
  const dir = makeTempTree('host-tool-opencode-invalid-config-');
  const valid = { baseURL: 'http://127.0.0.1:43184/v1', providerId: 'plan84', modelId: 'probe' };
  for (const badId of ['', '-probe', 'Probe', 'probe/1', 'probe_1', 'probe\n', 42]) {
    await assert.rejects(writeRehearsalConfig(dir, { ...valid, providerId: badId }), /Invalid providerId/);
    await assert.rejects(writeRehearsalConfig(dir, { ...valid, modelId: badId }), /Invalid modelId/);
  }
  for (const badURL of ['http://localhost:43184/v1', 'https://127.0.0.1:43184/v1', 'http://10.0.0.1:43184/v1',
    'http://127.0.0.1:43184/v1/extra', '']) {
    await assert.rejects(writeRehearsalConfig(dir, { ...valid, baseURL: badURL }), /baseURL must be/);
  }
  assert.deepEqual(await readdir(dir), []);
});

test('writes the supplied plugin directories, including an explicit empty list', async () => {
  const dir = makeTempTree('host-tool-opencode-plugins-');
  const plugin = makeTempTree('host-tool-opencode-plugin-');
  const options = { baseURL: 'http://127.0.0.1:43184/v1', providerId: 'plan84', modelId: 'probe' };
  for (const plugins of [[plugin, dir], []]) {
    const { configPath } = await writeRehearsalConfig(dir, { ...options, plugins });
    assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')).plugins, plugins);
  }
});

test('rejects invalid plugin declarations before writing a config', async () => {
  const dir = makeTempTree('host-tool-opencode-invalid-plugins-');
  const file = path.join(dir, 'plugin.js');
  await writeFile(file, '', 'utf8');
  const options = { baseURL: 'http://127.0.0.1:43184/v1', providerId: 'plan84', modelId: 'probe' };
  for (const plugins of [null, dir, ['relative'], [file], [path.join(dir, 'missing')], [42], Array(1)]) {
    await assert.rejects(writeRehearsalConfig(dir, { ...options, plugins }), /plugins|Each plugin/);
  }
  assert.deepEqual(await readdir(dir), ['plugin.js']);
});
