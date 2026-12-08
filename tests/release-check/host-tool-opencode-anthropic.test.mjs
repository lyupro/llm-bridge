/** Verifies the Plan_84 D13/D14 Messages fixture over loopback HTTP. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { Server } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import {
  startAnthropicFixture, writeAnthropicProbeConfig,
} from '../../scripts/release-check/host-tool-opencode-anthropic.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const toolInput = { role: 'codex-build', task_file: 'C:/rehearsal/Probe Prüfe.md' };
const toolUseId = 'toolu_probe_1';
const titleText = 'Plan 84 title';
const finalText = 'S4c4 complete ✓';
const toolText = 'S4c4 tool result ✓';
const offeredTool = (name) => ({ name, input_schema: { type: 'object' } });
const firstTurn = {
  model: 'probe-1', stream: true, max_tokens: 32_000,
  tools: [offeredTool('run')],
  messages: [{ role: 'user', content: 'Run the probe.' }],
};
const titlePrompt = 'You name conversations so the user can find them later in a list of past sessions.';
const titleTurn = {
  model: 'probe-title', stream: true, max_tokens: 32_000,
  system: [{ type: 'text', text: titlePrompt }],
  messages: [{ role: 'user', content: 'Here is the first message of the conversation: Run the probe.' }],
};

function continuation(assistantId = toolUseId, resultId = assistantId, toolName = 'run') {
  return {
    ...firstTurn,
    tools: [offeredTool(toolName)],
    messages: [
      ...firstTurn.messages,
      { role: 'assistant', content: [{ type: 'tool_use', id: assistantId, name: toolName, input: toolInput }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: resultId,
        content: [{ type: 'text', text: toolText }] }] },
    ],
  };
}

async function setup(t, overrides) {
  const fixture = await startAnthropicFixture({ ...toolInput, titleText, finalText, ...overrides });
  t.after(() => fixture.close());
  return fixture;
}

function request(fixture, body, { route = '/messages?beta=true', method = 'POST', headers } = {}) {
  return fetch(`${fixture.baseURL}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
}

async function readSse(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const frames = (await response.text()).split('\n\n');
  assert.equal(frames.pop(), '');
  return frames.map((frame) => {
    const match = /^event: ([a-z_]+)\ndata: ([^\n]+)$/u.exec(frame);
    assert.ok(match, `Invalid SSE frame ${frame}`);
    const event = JSON.parse(match[2]);
    assert.equal(event.type, match[1]);
    return event;
  });
}

function assertMessage(events, model, stopReason, deltaCount) {
  assert.deepEqual(events.map((event) => event.type), [
    'message_start', 'content_block_start', ...Array(deltaCount).fill('content_block_delta'),
    'content_block_stop', 'message_delta', 'message_stop',
  ]);
  const { message } = events[0];
  assert.match(message.id, /^msg_/u);
  assert.deepEqual(message, {
    id: message.id, type: 'message', role: 'assistant', model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
  });
  for (const event of events.slice(1, -2)) assert.equal(event.index, 0);
  assert.deepEqual(events.at(-2), {
    type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: deltaCount },
  });
}

function assertTextMessage(events, model, text) {
  assertMessage(events, model, 'end_turn', 1);
  assert.deepEqual(events[1].content_block, { type: 'text', text: '' });
  assert.deepEqual(events[2].delta, { type: 'text_delta', text });
}

async function assertMismatch(response, status, code) {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), { error: { code } });
}

test('binds only numeric IPv4 loopback on a system-assigned port', async (t) => {
  const listen = t.mock.method(Server.prototype, 'listen');
  const fixture = await setup(t, { host: '0.0.0.0' });
  assert.equal(listen.mock.callCount(), 1);
  const [{ arguments: bind, this: server }] = listen.mock.calls;
  assert.deepEqual(bind, [0, '127.0.0.1']);
  assert.deepEqual(server.address(), { address: '127.0.0.1', family: 'IPv4', port: fixture.port });
  assert.ok(fixture.port > 0);
  assert.equal(fixture.baseURL, `http://127.0.0.1:${fixture.port}/v1`);
});

test('streams the Q7 tool turn with fragmented input and cumulative usage', async (t) => {
  const fixture = await setup(t);
  const events = await readSse(await request(fixture, firstTurn));
  assertMessage(events, firstTurn.model, 'tool_use', 2);
  assert.deepEqual(events[1].content_block, { type: 'tool_use', id: toolUseId, name: 'run', input: {} });
  const fragments = events.slice(2, 4).map(({ delta }) => {
    assert.equal(delta.type, 'input_json_delta');
    assert.ok(delta.partial_json.length > 0);
    return delta.partial_json;
  });
  assert.deepEqual(JSON.parse(fragments.join('')), toolInput);
  assert.equal(fixture.arrivals[0].kind, 'tool');
});

test('streams the continuation for the dispatched ID and records result text and history', async (t) => {
  const id = 'toolu_custom';
  const toolName = 'run-custom';
  const input = { ...toolInput, token: 'custom-input' };
  const fixture = await setup(t, { toolUseId: id, toolName, toolInput: input });
  const toolEvents = await readSse(await request(fixture, { ...firstTurn, tools: [offeredTool(toolName)] }));
  assert.deepEqual(toolEvents[1].content_block, { type: 'tool_use', id, name: toolName, input: {} });
  assert.deepEqual(JSON.parse(toolEvents.slice(2, 4).map(({ delta }) => delta.partial_json).join('')), input);

  const next = continuation(id, id, toolName);
  next.messages.at(-1).content.push({ type: 'tool_result', tool_use_id: 'toolu_other', content: 'Plain text' });
  const events = await readSse(await request(fixture, next));
  assertTextMessage(events, firstTurn.model, finalText);
  assert.notEqual(events[0].message.id, toolEvents[0].message.id);
  assert.deepEqual(fixture.arrivals[1], {
    index: 2, method: 'POST', path: '/v1/messages', query: 'beta=true', apiKeyPresent: false,
    model: firstTurn.model, max_tokens: firstTurn.max_tokens, toolNames: [toolName],
    toolUseIds: [id], toolResults: [{ tool_use_id: id, text: toolText },
      { tool_use_id: 'toolu_other', text: 'Plain text' }], kind: 'continuation',
  });
});

test('recognizes the Q4 title independently of tool dispatch and model', async (t) => {
  const fixture = await setup(t);
  for (const body of [titleTurn, { ...titleTurn, system: titlePrompt, tools: [] }]) {
    assertTextMessage(await readSse(await request(fixture, body)), titleTurn.model, titleText);
    assert.equal(fixture.arrivals.at(-1).kind, 'title');
    assert.deepEqual(fixture.arrivals.at(-1).toolNames, []);
  }
});

test('rejects missing tools and unrelated results with recorded mismatches', async (t) => {
  const fixture = await setup(t);
  const missingTool = { ...firstTurn, tools: [offeredTool('different-tool')] };
  await assertMismatch(await request(fixture, missingTool), 400, 'missing-tool');
  assert.deepEqual(fixture.arrivals[0].toolNames, ['different-tool']);
  assert.equal(fixture.arrivals[0].mismatch, 'missing-tool');
  await assertMismatch(await request(fixture, continuation()), 400, 'unexpected-request');
  await readSse(await request(fixture, firstTurn));

  for (const body of [continuation(toolUseId, 'wrong'), continuation('wrong', toolUseId),
    { ...firstTurn, model: undefined },
    { ...titleTurn, system: [{ type: 'text', text: `Unrelated prompt. ${titlePrompt}` }] }]) {
    await assertMismatch(await request(fixture, body), 400, 'unexpected-request');
    assert.equal(fixture.arrivals.at(-1).kind, 'mismatch');
    assert.equal(fixture.arrivals.at(-1).mismatch, 'unexpected-request');
  }
});

test('records every rejected method, path, query and body', async (t) => {
  const fixture = await setup(t);
  const cases = [
    [firstTurn, { method: 'PUT' }, 404, 'not-found', '/v1/messages', 'beta=true'],
    [firstTurn, { route: '/wrong?beta=true' }, 404, 'not-found', '/v1/wrong', 'beta=true'],
    [firstTurn, { route: '/messages' }, 404, 'not-found', '/v1/messages', ''],
    [firstTurn, { route: '/messages?beta=false' }, 404, 'not-found', '/v1/messages', 'beta=false'],
    [firstTurn, { route: '/messages?beta=true&other=1' }, 404, 'not-found', '/v1/messages', 'beta=true&other=1'],
    ['broken JSON', {}, 400, 'invalid-json', '/v1/messages', 'beta=true'],
    [{ ...firstTurn, stream: false }, {}, 400, 'stream-required', '/v1/messages', 'beta=true'],
    [{ ...firstTurn, stream: undefined }, {}, 400, 'stream-required', '/v1/messages', 'beta=true'],
  ];
  for (const [index, [body, options, status, code, pathname, query]] of cases.entries()) {
    await assertMismatch(await request(fixture, body, options), status, code);
    assert.equal(fixture.arrivals.length, index + 1);
    assert.deepEqual(fixture.arrivals.at(-1), {
      index: index + 1, method: options.method ?? 'POST', path: pathname, query, apiKeyPresent: false,
      kind: 'mismatch', mismatch: code, toolUseIds: [], toolResults: [],
      ...(code === 'invalid-json' ? { toolNames: [] } :
        { model: firstTurn.model, max_tokens: firstTurn.max_tokens, toolNames: ['run'] }),
    });
  }
});

test('counts a slow arrival before its body can be parsed or classified', async (t) => {
  const listen = t.mock.method(Server.prototype, 'listen');
  const fixture = await setup(t);
  const [{ this: server }] = listen.mock.calls;
  const signal = AbortSignal.timeout(5_000);
  const ingress = once(server, 'request', { signal });
  let upload;
  const body = new ReadableStream({
    start(controller) {
      upload = controller;
      controller.enqueue(new TextEncoder().encode('{"stream":'));
    },
  });
  const pending = fetch(`${fixture.baseURL}/messages?beta=true`, { method: 'POST', body, duplex: 'half', signal });
  try {
    await ingress;
    assert.deepEqual(fixture.arrivals, [{
      index: 1, method: 'POST', path: '/v1/messages', query: 'beta=true', apiKeyPresent: false,
      toolNames: [], toolUseIds: [], toolResults: [], kind: 'mismatch',
    }]);
  } finally {
    upload.enqueue(new TextEncoder().encode('false}'));
    upload.close();
    await assertMismatch(await pending, 400, 'stream-required');
  }
  assert.equal(fixture.arrivals.length, 1);
  assert.equal(fixture.arrivals[0].mismatch, 'stream-required');
});

test('records Q3 wire reasoning and only the presence of the API key', async (t) => {
  const fixture = await setup(t);
  const marker = 'synthetic-key-do-not-record';
  const adaptive = { type: 'adaptive', display: 'summarized' };
  const enabled = { type: 'enabled', budget_tokens: 16_000 };
  for (const [index, [thinking, effort]] of [[adaptive, 'high'], [enabled], [enabled, 'max']].entries()) {
    const body = {
      ...firstTurn, thinking: { ...thinking, extra: 'discard-body-marker' },
      output_config: { effort, format: { marker: 'discard-body-marker' } },
      system: 'discard-body-marker',
    };
    const headers = index === 0 ? { 'x-api-key': marker, 'x-example': 'discard-header-marker' } : undefined;
    await readSse(await request(fixture, body, { headers }));
    assert.deepEqual(fixture.arrivals[index], {
      index: index + 1, method: 'POST', path: '/v1/messages', query: 'beta=true', apiKeyPresent: index === 0,
      model: firstTurn.model, max_tokens: firstTurn.max_tokens, thinking,
      ...(effort === undefined ? {} : { effort }), toolNames: ['run'], toolUseIds: [], toolResults: [], kind: 'tool',
    });
  }
  const evidence = JSON.stringify(fixture.arrivals);
  for (const privateValue of [marker, 'discard-body-marker', 'discard-header-marker']) {
    assert.ok(!evidence.includes(privateValue));
  }
});

test('leaves a hanging continuation open until close ends it and releases the listener', async (t) => {
  const fixture = await setup(t, { mode: 'hang', finalText: undefined });
  await readSse(await request(fixture, firstTurn));
  const response = await request(fixture, continuation());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(fixture.arrivals.at(-1).kind, 'continuation');
  const body = response.text();
  assert.equal(await Promise.race([body.then(() => 'ended'), wait(50, 'open')]), 'open');
  const closed = fixture.close();
  assert.equal(fixture.close(), closed);
  await closed;
  assert.equal(await body, '');
  await assert.rejects(request(fixture, firstTurn), (error) => error.cause?.code === 'ECONNREFUSED');
});

test('writes the native Anthropic config with a fixed fake key and explicit model selector', async (t) => {
  const dir = makeTempTree('host-tool-anthropic-config-');
  const plugin = makeTempTree('host-tool-anthropic-plugin-');
  const { baseURL } = await setup(t);
  const modelId = 'probe-4.5';
  const configPath = path.join(dir, 'opencode.json');
  const expected = {
    providers: { anthropic: {
      package: '@opencode/ai/providers/anthropic', settings: { baseURL, apiKey: 'dummy' },
    } },
    share: 'disabled', autoupdate: false,
  };
  for (const [extra, expectedModel, expectedConfig] of [
    [{}, 'anthropic/probe-4.5', expected],
    [{ variant: 'effort-high.1', plugins: [plugin] }, 'anthropic/probe-4.5#effort-high.1',
      { ...expected, plugins: [plugin] }],
  ]) {
    assert.deepEqual(await writeAnthropicProbeConfig(dir, { baseURL, modelId, ...extra }), {
      configPath, model: expectedModel,
    });
    assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), expectedConfig);
  }
});

test('rejects invalid model IDs, variants and base URLs before writing a config', async () => {
  const dir = makeTempTree('host-tool-anthropic-invalid-config-');
  const valid = { baseURL: 'http://127.0.0.1:43184/v1', modelId: 'probe-1' };
  for (const invalid of ['', '.probe', '-probe', 'Probe', 'probe/1', 'probe_1', 'probe\n', null, 42]) {
    await assert.rejects(writeAnthropicProbeConfig(dir, { ...valid, modelId: invalid }), /Invalid modelId/);
    await assert.rejects(writeAnthropicProbeConfig(dir, { ...valid, variant: invalid }), /Invalid variant/);
  }
  for (const baseURL of [
    'http://192.0.2.1:43184/v1', 'http://localhost:43184/v1', 'http://[::1]:43184/v1',
    'https://127.0.0.1:43184/v1', 'http://127.0.0.1:65536/v1', 'http://127.0.0.1:43184/v1?x=1',
  ]) {
    await assert.rejects(writeAnthropicProbeConfig(dir, { ...valid, baseURL }), /baseURL must be/);
  }
  await assert.rejects(writeAnthropicProbeConfig(dir, { ...valid, plugins: ['relative'] }), /absolute paths/);
  assert.deepEqual(await readdir(dir), []);
});
