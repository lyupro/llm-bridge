/** Verifies the Plan_85 rehearsal stub and its wire contract with the probe observer. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { pipeline } from 'node:stream';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGunzip, createZstdDecompress } from 'node:zlib';
import { startResponsesStub } from '../../scripts/release-check/responses-stub-server.mjs';
import { startLoopbackObserver } from '../../src/home/lib/runner/loopback-observer.mjs';

const COMMAND = 'git show HEAD:fixture.txt';
const FIRST_INPUT = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Read the fixture' }] }];
const DECODERS = new Map([['gzip', createGunzip], ['zstd', createZstdDecompress]]);

async function startStub(t, options) {
  const stub = await startResponsesStub(options);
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
  return assertTurn(frames.map(parseFrame));
}

function parseFrame(frame) {
  const [event, data] = frame.split('\n');
  const payload = JSON.parse(data.slice('data: '.length));
  assert.equal(event, `event: ${payload.type}`);
  return payload;
}

function assertTurn(events) {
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

async function openWireTurn(baseUrl, input, acceptEncoding, coding, mediaType = 'text/event-stream') {
  const headers = { 'content-type': 'application/json' };
  if (acceptEncoding !== undefined) headers['accept-encoding'] = acceptEncoding;
  const request = http.request(`${baseUrl}/responses`, { method: 'POST', headers, agent: false });
  const responded = once(request, 'response');
  request.end(JSON.stringify({ input }));
  const [incoming] = await responded;
  assert.equal(incoming.statusCode, 200);
  assert.equal(incoming.headers['content-type'], mediaType ?? undefined);
  assert.equal(incoming.headers['content-encoding'], coding === 'identity' ? undefined : coding);
  return incoming;
}

async function readWireTurn(incoming, holdOpen = false) {
  const decode = DECODERS.get(incoming.headers['content-encoding']);
  const stream = decode ? pipeline(incoming, decode(), () => {}) : incoming;
  stream.setEncoding('utf8');
  const events = [];
  let pending = '';
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    pending += chunk;
    let boundary;
    while ((boundary = pending.indexOf('\n\n')) !== -1) {
      events.push(parseFrame(pending.slice(0, boundary)));
      pending = pending.slice(boundary + 2);
    }
    if (holdOpen && events.at(-1)?.type === 'response.completed') break;
  }
  assert.equal(pending, '');
  return assertTurn(events);
}

function continuationInput(call) {
  return [...FIRST_INPUT, call, { type: 'function_call_output', call_id: call.call_id, output: 'fixture contents' }];
}

function assertDirectCall(item) {
  assert.equal(item.type, 'function_call');
  assert.equal(item.name, 'exec_command');
  assert.deepEqual(JSON.parse(item.arguments), { cmd: COMMAND });
  assert.equal(typeof item.call_id, 'string');
  assert.ok(item.call_id);
}

function assertDone(item) {
  assert.equal(item.type, 'message');
  assert.equal(item.role, 'assistant');
  assert.deepEqual(item.content, [{ type: 'output_text', text: 'DONE' }]);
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
    { method: 'POST', path: '/responses', hasFunctionCallOutput: false, coding: 'identity' },
    { method: 'POST', path: '/responses', hasFunctionCallOutput: false, coding: 'identity' },
  ]);
});

test('emits DONE after receiving a function_call_output', async (t) => {
  const stub = await startStub(t);
  const call = await streamTurn(stub.baseUrl, FIRST_INPUT);
  const item = await streamTurn(stub.baseUrl, continuationInput(call));
  assertDone(item);
  assert.deepEqual(stub.requests, [
    { method: 'POST', path: '/responses', hasFunctionCallOutput: false, coding: 'identity' },
    { method: 'POST', path: '/responses', hasFunctionCallOutput: true, coding: 'identity' },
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

for (const coding of DECODERS.keys()) {
  test(`decodes both ${coding} turns through EOF when holdOpen is off`, { timeout: 5000 }, async (t) => {
    const stub = await startStub(t, { coding });
    const accepted = `br, ${coding.toUpperCase()};q=0.5`;
    const initial = await openWireTurn(stub.baseUrl, FIRST_INPUT, accepted, coding);
    const call = await readWireTurn(initial);
    assertDirectCall(call);
    const continuation = await openWireTurn(stub.baseUrl, continuationInput(call), accepted, coding);
    assertDone(await readWireTurn(continuation));
    assert.deepEqual(stub.requests.map(({ coding }) => coding), [coding, coding]);
  });

  test(`falls back to identity when ${coding} is absent or unacceptable`, { timeout: 5000 }, async (t) => {
    const stub = await startStub(t, { coding });
    for (const accept of [undefined, 'br, deflate', `${coding};q=0`]) {
      assertDirectCall(await readWireTurn(await openWireTurn(stub.baseUrl, FIRST_INPUT, accept, 'identity')));
    }
    assert.deepEqual(stub.requests.map(({ coding }) => coding), ['identity', 'identity', 'identity']);
  });
}

test('rejects an unsupported response coding', async () => {
  await assert.rejects(startResponsesStub({ coding: 'br' }), /invalid coding/);
});

test('rejects an unsupported response content type', async () => {
  await assert.rejects(startResponsesStub({ contentType: 'xml' }), /invalid contentType/);
});

for (const coding of ['identity', ...DECODERS.keys()]) {
  const mediaTypes = [['missing', null], ['json', 'application/json']];

  test(`only the declared content type changes on the ${coding} wire stream`, { timeout: 5000 }, async (t) => {
    let sseBody;
    for (const [contentType, mediaType] of [['sse', 'text/event-stream'], ...mediaTypes]) {
      const stub = await startStub(t, { coding, contentType });
      const incoming = await openWireTurn(stub.baseUrl, FIRST_INPUT, coding, coding, mediaType);
      const decode = DECODERS.get(coding);
      const body = await text(decode ? pipeline(incoming, decode(), () => {}) : incoming);
      // D49 varies the header only. Fresh IDs are the sole expected differences between turns.
      const normalized = body.replace(/(?<="(?:resp|fc|call)_)[\da-f-]{36}(?=")/g, 'UUID');
      if (contentType === 'sse') sseBody = normalized;
      else assert.equal(normalized, sseBody, contentType);
    }
  });

  for (const [contentType, mediaType] of mediaTypes) {
    test(`the real observer credits ${coding} with content type ${contentType} on client close`, { timeout: 5000 }, async (t) => {
      const stub = await startStub(t, { coding, contentType, holdOpen: true });
      const responses = new EventEmitter();
      const observer = await startLoopbackObserver({
        upstreamBase: stub.baseUrl,
        onObservation(observation) {
          if (observation.phase === 'response') responses.emit('response', observation);
        },
      });
      t.after(observer.close);

      const observed = once(responses, 'response');
      const incoming = await openWireTurn(`http://127.0.0.1:${observer.port}`, FIRST_INPUT, coding, coding, mediaType);
      await readWireTurn(incoming, true);
      incoming.destroy();
      // D49 gives completion credit despite the missing or foreign declaration.
      const [verdict] = await observed;
      assert.partialDeepStrictEqual(verdict, {
        reason: 'client-aborted',
        completed: true,
        inspection: { inspection: 'ok', coding, contentTypeClass: mediaType ?? 'missing' },
      });
    });
  }
}

for (const coding of ['identity', ...DECODERS.keys()]) {
  test(`flushes both ${coding} turns before EOF and closes only on client abort or stub shutdown`, { timeout: 5000 }, async (t) => {
    const upstream = [];
    const writeHead = http.ServerResponse.prototype.writeHead;
    t.mock.method(http.ServerResponse.prototype, 'writeHead', function (...args) {
      upstream.push(this);
      return writeHead.apply(this, args);
    });
    const stub = await startStub(t, { coding, holdOpen: true });
    const initial = await openWireTurn(stub.baseUrl, FIRST_INPUT, coding, coding);
    const closedByClient = once(upstream[0], 'close');
    // D48 requires every frame to decode while the upstream still has the stream open.
    const call = await readWireTurn(initial, true);
    assertDirectCall(call);
    assert.equal(upstream[0].writableEnded, false);
    assert.equal(upstream[0].destroyed, false);
    initial.destroy();
    await closedByClient;
    assert.equal(upstream[0].writableEnded, false);

    const continuation = await openWireTurn(stub.baseUrl, continuationInput(call), coding, coding);
    const closedByStub = once(upstream[1], 'close');
    assertDone(await readWireTurn(continuation, true));
    assert.equal(upstream[1].writableEnded, false);
    assert.equal(upstream[1].destroyed, false);
    await stub.close();
    await closedByStub;
  });

  test(`the real observer credits both ${coding} responses when the client closes after completion`, { timeout: 5000 }, async (t) => {
    const stub = await startStub(t, { coding, holdOpen: true });
    const responses = new EventEmitter();
    const observer = await startLoopbackObserver({
      upstreamBase: stub.baseUrl,
      onObservation(observation) {
        if (observation.phase === 'response') responses.emit('response', observation);
      },
    });
    t.after(observer.close);

    let input = FIRST_INPUT;
    for (const seq of [1, 2]) {
      const observed = once(responses, 'response');
      const incoming = await openWireTurn(`http://127.0.0.1:${observer.port}`, input, coding, coding);
      const item = await readWireTurn(incoming, true);
      incoming.destroy();
      const [verdict] = await observed;
      assert.partialDeepStrictEqual(verdict, {
        seq, reason: 'client-aborted', completed: true, inspection: { coding, inspection: 'ok' },
      });
      if (seq === 1) {
        assertDirectCall(item);
        input = continuationInput(item);
      } else {
        assertDone(item);
      }
    }
  });
}

test('the CLI prints one base URL and serves the requested coding and content type with hold-open', { timeout: 10_000 }, async (t) => {
  const script = fileURLToPath(new URL('../../scripts/release-check/responses-stub-server.mjs', import.meta.url));
  const args = [script, '--hold-open', '--port', '0', '--coding', 'gzip', '--content-type', 'missing'];
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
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
  assert.equal(response.headers.get('content-type'), 'application/json');
  await response.json();
  const incoming = await openWireTurn(stdout.trim(), FIRST_INPUT, 'gzip', 'gzip', null);
  assertDirectCall(await readWireTurn(incoming, true));
  assert.equal(incoming.complete, false);
  incoming.destroy();

  child.kill('SIGTERM');
  const [code, signal] = await closed;
  if (process.platform !== 'win32') assert.deepEqual([code, signal], [0, null]);
  assert.match(stdout, /^http:\/\/127\.0\.0\.1:[1-9]\d*\r?\n$/);
  assert.equal(stderr, '');
});

test('the CLI rejects an unknown --content-type value', () => {
  const script = fileURLToPath(new URL('../../scripts/release-check/responses-stub-server.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--content-type', 'xml'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--content-type sse\|missing\|json/);
});
