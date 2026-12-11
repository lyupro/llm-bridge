/** Verifies the Plan_85 rehearsal stub and its wire contract with the probe observer. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startResponsesStub } from '../../scripts/release-check/responses-stub-server.mjs';
import { startLoopbackObserver } from '../../src/home/lib/runner/loopback-observer.mjs';

const COMMAND = 'git show HEAD:fixture.txt';
const FIRST_INPUT = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Read the fixture' }] }];

async function startStub(t) {
  const stub = await startResponsesStub();
  t.after(stub.close);
  return stub;
}

async function streamTurn(baseUrl, input) {
  const response = await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer synthetic-token' },
    body: JSON.stringify({ input }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const frames = (await response.text()).split('\n\n');
  assert.equal(frames.pop(), '');
  const events = frames.map((frame) => {
    const [event, data] = frame.split('\n');
    const payload = JSON.parse(data.slice('data: '.length));
    assert.equal(event, `event: ${payload.type}`);
    return payload;
  });
  assert.deepEqual(events.map(({ type }) => type), [
    'response.created', 'response.output_item.done', 'response.completed',
  ]);
  const id = events[0].response.id;
  assert.equal(typeof id, 'string');
  assert.ok(id);
  assert.deepEqual(events[2].response, {
    id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  });
  return events[1].item;
}

function assertDirectCall(item) {
  assert.equal(item.type, 'function_call');
  assert.equal(item.name, 'exec_command');
  assert.deepEqual(JSON.parse(item.arguments), { cmd: COMMAND });
  assert.equal(typeof item.call_id, 'string');
  assert.ok(item.call_id);
}

test('binds only to the IPv4 loopback address', async (t) => {
  const listen = http.Server.prototype.listen;
  let server;
  t.mock.method(http.Server.prototype, 'listen', function (...args) {
    server = this;
    return listen.apply(this, args);
  });
  const stub = await startStub(t);
  const { address, family, port } = server.address();
  assert.equal(address, '127.0.0.1');
  assert.equal(family, 'IPv4');
  assert.ok(port > 0);
  assert.equal(stub.baseUrl, `http://127.0.0.1:${port}`);
});

test('returns the empty Codex model catalog for a versioned GET', async (t) => {
  const stub = await startStub(t);
  const response = await fetch(`${stub.baseUrl}/models?client_version=0.175.0`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(await response.json(), { models: [] });
  assert.deepEqual(stub.requests, [{ method: 'GET', path: '/models', hasFunctionCallOutput: false }]);
});

test('emits the direct exec_command with a fresh call ID for each initial turn', async (t) => {
  const stub = await startStub(t);
  const first = await streamTurn(stub.baseUrl, FIRST_INPUT);
  const second = await streamTurn(stub.baseUrl, FIRST_INPUT);
  assertDirectCall(first);
  assertDirectCall(second);
  assert.notEqual(first.call_id, second.call_id);
  assert.deepEqual(stub.requests, [
    { method: 'POST', path: '/responses', hasFunctionCallOutput: false },
    { method: 'POST', path: '/responses', hasFunctionCallOutput: false },
  ]);
});

test('emits DONE after receiving a function_call_output', async (t) => {
  const stub = await startStub(t);
  const call = await streamTurn(stub.baseUrl, FIRST_INPUT);
  const item = await streamTurn(stub.baseUrl, [
    ...FIRST_INPUT, call, { type: 'function_call_output', call_id: call.call_id, output: 'fixture contents' },
  ]);
  assert.equal(item.type, 'message');
  assert.equal(item.role, 'assistant');
  assert.deepEqual(item.content, [{ type: 'output_text', text: 'DONE' }]);
  assert.deepEqual(stub.requests, [
    { method: 'POST', path: '/responses', hasFunctionCallOutput: false },
    { method: 'POST', path: '/responses', hasFunctionCallOutput: true },
  ]);
});

test('returns 404 for unmatched paths and methods and 400 for malformed JSON', async (t) => {
  const stub = await startStub(t);
  for (const [method, path] of [['GET', '/unknown'], ['GET', '/responses'], ['POST', '/models']]) {
    const response = await fetch(`${stub.baseUrl}${path}`, { method });
    assert.equal(response.status, 404);
  }
  const response = await fetch(`${stub.baseUrl}/responses`, { method: 'POST', body: '{' });
  assert.equal(response.status, 400);
});

test('the probe observer decodes the requests and marks both forwarded SSE responses completed', async (t) => {
  const stub = await startStub(t);
  const observations = [];
  const observer = await startLoopbackObserver({
    upstreamBase: stub.baseUrl,
    onObservation: (observation) => observations.push(observation),
  });
  t.after(observer.close);
  const observerUrl = `http://127.0.0.1:${observer.port}`;

  const call = await streamTurn(observerUrl, FIRST_INPUT);
  assertDirectCall(call);
  const output = 'synthetic exec_command result';
  await streamTurn(observerUrl, [
    ...FIRST_INPUT, call, { type: 'function_call_output', call_id: call.call_id, output },
  ]);

  const [initial, initialResponse, continuation, continuationResponse] = observations;
  assert.equal(observations.length, 4);
  assert.deepEqual(initial.decoded, { ok: true, reason: null });
  assert.deepEqual(initial.items, []);
  const { inspection: initialInspection, ...initialRest } = initialResponse;
  assert.deepEqual(initialRest, {
    seq: initial.seq, phase: 'response', upstreamStatus: 200, reason: null, completed: true,
  });
  assert.equal(initialInspection.inspection, 'ok');
  assert.equal(initialInspection.coding, 'identity');
  assert.deepEqual(continuation.decoded, { ok: true, reason: null });
  assert.deepEqual(continuation.calls, [{ callId: call.call_id, name: 'exec_command', args: { cmd: COMMAND } }]);
  assert.deepEqual(continuation.items, [{ callId: call.call_id, shape: 'string', bytes: Buffer.from(output, 'utf8') }]);
  const { inspection: continuationInspection, ...continuationRest } = continuationResponse;
  assert.deepEqual(continuationRest, {
    seq: continuation.seq, phase: 'response', upstreamStatus: 200, reason: null, completed: true,
  });
  assert.equal(continuationInspection.inspection, 'ok');
});

test('the CLI prints one base URL and serves until stopped', { timeout: 10_000 }, async (t) => {
  const script = fileURLToPath(new URL('../../scripts/release-check/responses-stub-server.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  let stdout = '';
  let stderr = '';
  const ready = new Promise((resolve) => {
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('\n')) resolve();
    });
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  await Promise.race([ready, closed]);
  assert.match(stdout, /^http:\/\/127\.0\.0\.1:[1-9]\d*\r?\n$/);
  const response = await fetch(`${stdout.trim()}/models`);
  assert.equal(response.status, 200);
  await response.json();

  child.kill('SIGTERM');
  const [code, signal] = await closed;
  if (process.platform !== 'win32') assert.deepEqual([code, signal], [0, null]);
  assert.match(stdout, /^http:\/\/127\.0\.0\.1:[1-9]\d*\r?\n$/);
  assert.equal(stderr, '');
});
