/** Checks HTTP streaming, attempt shutdown, and the Plan_85 D45 observation privacy boundary. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { persistableObservation, startLoopbackObserver } from '../../src/home/lib/runner/loopback-observer.mjs';

const TOKEN = 'SYNTHETIC-SECRET-123';
const OUTPUT = 'SYNTHETIC-BODY-456';
const CALL_ID = 'call-SYNTHETIC-789';
const AUTHORIZATION = `Bearer ${TOKEN}`;
const BODY = Buffer.from(JSON.stringify({
  previous_response_id: OUTPUT,
  input: [{ type: 'function_call_output', call_id: CALL_ID, output: OUTPUT }],
}), 'utf8');

async function fakeUpstream(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const { port } = server.address();
  return { server, port, upstreamBase: `http://127.0.0.1:${port}/backend-api/codex/` };
}

async function observer(t, upstreamBase, onObservation) {
  const value = await startLoopbackObserver({ upstreamBase, onObservation });
  t.after(value.close);
  return value;
}

function send(port, options = {}) {
  const req = http.request({
    hostname: '127.0.0.1', port, path: '/responses', method: 'POST', agent: false, ...options,
  });
  req.setTimeout(3000, () => req.destroy(new Error('fixture request timed out')));
  return req;
}

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function exchange(port, body, headers) {
  const req = send(port, { headers });
  const response = once(req, 'response');
  req.end(body);
  const [res] = await response;
  return { status: res.statusCode, body: await collect(res) };
}

function assertPrivate(value) {
  for (const secret of [TOKEN, OUTPUT, CALL_ID]) assert.equal(value.includes(secret), false);
}

test('joins the upstream path, filters hop headers, and streams byte-identical SSE before upstream end', async (t) => {
  const first = Buffer.from('data: résumé\r\n\r\n', 'utf8');
  const second = Buffer.from('data: [DONE]\n\n', 'utf8');
  const release = Promise.withResolvers();
  const observations = [];
  let observedBeforeUpstream = false;
  let upstreamEnded = false;
  let received;
  const upstream = await fakeUpstream(t, async (req, res) => {
    received = { method: req.method, path: req.url, headers: req.headers, body: await collect(req) };
    res.writeHead(202, {
      'content-type': 'text/event-stream', connection: 'x-upstream-hop',
      'x-upstream-hop': 'drop', 'proxy-test': 'drop', 'x-upstream-end-to-end': 'keep',
    });
    res.write(first);
    await release.promise;
    await delay(15);
    upstreamEnded = true;
    res.end(second);
  });
  t.after(release.resolve);
  const { port } = await observer(t, upstream.upstreamBase, (value) => {
    observations.push(value);
    if (!value.phase) observedBeforeUpstream = received === undefined;
  });
  const req = send(port, {
    method: 'PATCH', path: '/responses?fixture=1%2F2', headers: {
      authorization: AUTHORIZATION, host: 'ignored.example', connection: 'x-client-hop',
      'x-client-hop': 'drop', 'proxy-test': 'drop', te: 'trailers', 'keep-alive': 'timeout=5',
      'x-client-end-to-end': 'keep', trailer: 'x-trailing',
    },
  });
  const response = once(req, 'response');
  req.write(BODY);
  req.addTrailers({ 'x-trailing': 'drop' });
  req.end();
  const [res] = await response;
  const chunks = [];
  let bytes = 0;
  let firstReceived = false;
  for await (const chunk of res) {
    chunks.push(chunk);
    bytes += chunk.length;
    if (!firstReceived && bytes >= first.length) {
      assert.equal(upstreamEnded, false);
      assert.deepEqual(Buffer.concat(chunks), first);
      assert.equal(observations.length, 1);
      firstReceived = true;
      release.resolve();
    }
  }
  assert.equal(upstreamEnded, true);
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([first, second]));
  assert.equal(res.statusCode, 202);
  assert.equal(res.headers['content-type'], 'text/event-stream');
  assert.equal(res.headers['x-upstream-end-to-end'], 'keep');
  assert.equal(res.headers['x-upstream-hop'], undefined);
  assert.equal(res.headers['proxy-test'], undefined);
  assert.equal(received.method, 'PATCH');
  assert.equal(received.path, '/backend-api/codex/responses?fixture=1%2F2');
  assert.deepEqual(received.body, BODY);
  assert.equal(received.headers.authorization, AUTHORIZATION);
  assert.equal(received.headers.host, `127.0.0.1:${upstream.port}`);
  assert.equal(received.headers['content-length'], String(BODY.length));
  assert.equal(received.headers['x-client-end-to-end'], 'keep');
  for (const name of ['x-client-hop', 'proxy-test', 'te', 'keep-alive', 'trailer', 'transfer-encoding']) {
    assert.equal(received.headers[name], undefined, name);
  }
  assert.equal(observedBeforeUpstream, true);
  assert.deepEqual(observations[1], { seq: 1, phase: 'response', upstreamStatus: 202, reason: null });
});

test('decodes gzip and zstd in memory while forwarding the compressed bytes', async (t) => {
  const observations = [];
  const received = [];
  const { upstreamBase } = await fakeUpstream(t, async (req, res) => {
    received.push({ encoding: req.headers['content-encoding'], body: await collect(req) });
    res.writeHead(204).end();
  });
  const { port } = await observer(t, upstreamBase, (value) => observations.push(value));
  for (const [encoding, compress] of [['gzip', gzipSync], ['zstd', zstdCompressSync]]) {
    const body = compress(BODY);
    const result = await exchange(port, body, { 'content-encoding': encoding });
    assert.equal(result.status, 204);
    const seq = received.length;
    assert.deepEqual(received[seq - 1], { encoding, body });
    const [request, response] = observations.slice((seq - 1) * 2);
    assert.deepEqual(request.items, [{ callId: CALL_ID, shape: 'string', bytes: Buffer.from(OUTPUT, 'utf8') }]);
    assert.deepEqual(persistableObservation(request), {
      seq, method: 'POST', path: '/responses', bodyBytes: body.length, contentEncoding: encoding,
      decoded: { ok: true, reason: null }, previousResponseId: true,
      items: [{ shape: 'string', bytes: Buffer.byteLength(OUTPUT), sha256: createHash('sha256').update(OUTPUT).digest('hex') }],
    });
    assert.deepEqual(response, { seq, phase: 'response', upstreamStatus: 204, reason: null });
  }
});

test('persists and reports no request secrets even when the observation callback throws', async (t) => {
  const observations = [];
  const { upstreamBase } = await fakeUpstream(t, (req, res) => {
    req.resume();
    res.end('ok');
  });
  const output = [];
  const [stdout, stderr] = [process.stdout, process.stderr].map((stream) => {
    const write = stream.write.bind(stream);
    return t.mock.method(stream, 'write', (chunk, ...args) => {
      // The node:test worker also uses stdout for its own reporting frames.
      output.push(String(chunk));
      return write(chunk, ...args);
    });
  });
  try {
    const { port } = await observer(t, upstreamBase, (value) => {
      observations.push(value);
      const error = new Error(`${TOKEN} ${OUTPUT} ${CALL_ID}`);
      if (value.phase) return Promise.reject(error);
      throw error;
    });
    const headers = { authorization: AUTHORIZATION };
    const result = await exchange(port, BODY, headers);
    assert.equal(result.status, 200);
    const unknown = await exchange(port, BODY, { ...headers, 'content-encoding': TOKEN });
    assert.equal(unknown.status, 200);
    const req = send(port, { path: `/responses?fixture=${TOKEN}`, headers });
    const response = once(req, 'response');
    req.end(BODY);
    await collect((await response)[0]);
    await assert.rejects(startLoopbackObserver({ upstreamBase: `invalid ${TOKEN}`, onObservation() {} }), (error) => {
      assertPrivate(String(error.stack));
      return error.message === 'invalid-upstream-base';
    });
  } finally {
    stdout.mock.restore();
    stderr.mock.restore();
  }
  assertPrivate(output.join(''));
  assert.equal(observations.length, 6);
  for (const value of observations) assertPrivate(JSON.stringify(persistableObservation(value)));
  assert.equal(observations[2].contentEncoding, 'unsupported');
  assert.deepEqual(observations[2].decoded, { ok: false, reason: 'encoding-unsupported' });
  assert.equal(observations[4].path, '/responses');
  const request = observations[0];
  assert.deepEqual(persistableObservation({ ...request, headers: AUTHORIZATION, decoded: { ...request.decoded, extra: OUTPUT } }),
    persistableObservation(request));
});

test('accepts the P1 cap and rejects larger wire or expanded bodies without forwarding', async (t) => {
  const cap = 64 * 1024 * 1024;
  const observations = [];
  const forwardedLengths = [];
  const { upstreamBase } = await fakeUpstream(t, (req, res) => {
    let bytes = 0;
    req.on('data', (chunk) => { bytes += chunk.length; });
    req.once('end', () => {
      forwardedLengths.push(bytes);
      res.end();
    });
  });
  const { port } = await observer(t, upstreamBase, (value) => observations.push(value));
  const body = Buffer.alloc(cap + 1, 0x20);
  body.write('{"input":[]}', 'utf8');
  for (const [payload, headers] of [[body, {}], [gzipSync(body), { 'content-encoding': 'gzip' }]]) {
    const result = await exchange(port, payload, headers);
    assert.equal(result.status, 413);
    assert.equal(result.body.toString('utf8'), 'Payload Too Large');
  }
  assert.deepEqual(forwardedLengths, []);
  assert.equal((await exchange(port, body.subarray(0, cap), {})).status, 200);
  assert.deepEqual(forwardedLengths, [cap]);
  assert.equal(observations.length, 6);
  assert.deepEqual(observations[4].decoded, { ok: true, reason: null });
  for (const [index, value] of observations.slice(0, 4).entries()) {
    assert.equal(value.seq, Math.floor(index / 2) + 1);
    assert.equal(value.phase === 'response' ? value.reason : value.decoded.reason, 'body-too-large');
  }
});

test('returns a fixed 502 for an unreachable upstream', async (t) => {
  const observations = [];
  const { server, upstreamBase } = await fakeUpstream(t, () => {});
  const { port } = await observer(t, upstreamBase, (value) => observations.push(persistableObservation(value)));
  await new Promise((resolve) => server.close(resolve));
  const result = await exchange(port, BODY, { authorization: AUTHORIZATION });
  assert.equal(result.status, 502);
  assert.equal(result.body.toString('utf8'), 'Bad Gateway');
  assert.deepEqual(observations[1], { seq: 1, phase: 'response', upstreamStatus: null, reason: 'upstream-error' });
  assertPrivate(JSON.stringify({ observations, result: result.body.toString('utf8') }));
});

test('refuses a WebSocket upgrade with 501 before contacting the upstream', async (t) => {
  let forwarded = 0;
  const { upstreamBase } = await fakeUpstream(t, (req, res) => {
    forwarded++;
    req.resume();
    res.end();
  });
  const observations = [];
  const { port } = await observer(t, upstreamBase, (value) => observations.push(value));
  const result = await exchange(port, undefined, { connection: 'Upgrade', upgrade: 'websocket' });
  assert.equal(result.status, 501);
  assert.equal(forwarded, 0);
  assert.equal(observations[0].decoded.reason, 'websocket-refused');
  assert.deepEqual(observations[1], { seq: 1, phase: 'response', upstreamStatus: null, reason: 'websocket-refused' });
});

test('fails an upstream protocol switch without opening a tunnel', async (t) => {
  const observations = [];
  const { upstreamBase } = await fakeUpstream(t, (req, res) => {
    req.resume();
    res.writeHead(101, { connection: 'Upgrade', upgrade: 'websocket' }).end();
  });
  const { port } = await observer(t, upstreamBase, (value) => observations.push(value));
  assert.equal((await exchange(port, BODY, {})).status, 502);
  assert.deepEqual(observations[1], { seq: 1, phase: 'response', upstreamStatus: null, reason: 'upstream-error' });
});

test('validates the upstream scheme and loopback HTTP host before listening', async (t) => {
  for (const base of ['http://example.test', 'http://localhost', 'ftp://127.0.0.1', 'file:///']) {
    await assert.rejects(startLoopbackObserver({ upstreamBase: base, onObservation() {} }), {
      name: 'TypeError', message: 'invalid-upstream-base',
    });
  }
  const { port } = await observer(t, new URL('https://example.test/backend-api/codex'), () => {});
  assert.ok(port > 0);
});

test('reports an interrupted upstream response once after streaming its first bytes', async (t) => {
  const received = Promise.withResolvers();
  const observations = [];
  const { upstreamBase } = await fakeUpstream(t, (req, res) => {
    req.resume();
    res.write('partial');
    received.promise.then(() => res.destroy());
  });
  const { port } = await observer(t, upstreamBase, (value) => observations.push(value));
  const req = send(port);
  const response = once(req, 'response');
  req.end(BODY);
  const [res] = await response;
  const [first] = await once(res, 'data');
  assert.equal(first.toString('utf8'), 'partial');
  const aborted = once(res, 'aborted');
  received.resolve();
  await aborted;
  assert.deepEqual(observations.slice(1), [{ seq: 1, phase: 'response', upstreamStatus: 200, reason: 'response-aborted' }]);
});

test('tolerates a client abort and closes open sockets and the attempt listener', { timeout: 5000 }, async (t) => {
  const upstreamClosed = Promise.withResolvers();
  const { upstreamBase } = await fakeUpstream(t, (req, res) => {
    req.resume();
    res.write('partial');
    res.once('close', upstreamClosed.resolve);
  });
  const observations = [];
  const { port, close } = await observer(t, upstreamBase, (value) => observations.push(value));
  const req = send(port);
  const response = once(req, 'response');
  req.end(BODY);
  const [res] = await response;
  res.destroy();
  await upstreamClosed.promise;
  assert.deepEqual(observations.slice(1), [{ seq: 1, phase: 'response', upstreamStatus: 200, reason: 'client-aborted' }]);

  const idle = connect(port, '127.0.0.1');
  await once(idle, 'connect');
  const idleClosed = once(idle, 'close');
  const closing = close();
  assert.equal(close(), closing);
  await closing;
  await idleClosed;
  await assert.rejects(once(connect(port, '127.0.0.1'), 'connect'), { code: 'ECONNREFUSED' });
});
