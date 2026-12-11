/** Verifies Plan_85 D49 media eligibility, redacted diagnostics, and unchanged D48 credit over loopback HTTP. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { persistableObservation, startLoopbackObserver } from '../../src/home/lib/runner/loopback-observer.mjs';
import { MAX_BODY_BYTES } from '../../src/home/lib/runner/responses-request-decoder.mjs';

const TERMINAL = Buffer.from('data: {"type":"response.completed"}\n\n', 'utf8');
const REQUEST_BODY = Buffer.from('{"input":[]}', 'utf8');
const ACCEPT_ENCODING = 'zstd,gzip';
const END_TO_END = 'd49-test-header';
const PRIVATE_PARAMETER = 'SYNTHETIC-PRIVATE-CONTENT-TYPE';

async function fixture(t, respond) {
  const requests = [];
  const observations = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, acceptEncoding: req.headers['accept-encoding'] });
    req.resume();
    respond(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const upstreamPort = server.address().port;
  const observer = await startLoopbackObserver({
    upstreamBase: `http://127.0.0.1:${upstreamPort}`,
    onObservation(value) {
      if (value.phase === 'response') observations.push(value);
    },
  });
  t.after(observer.close);
  return { ...observer, upstreamPort, requests, observations };
}

async function requestResponse(port, { method = 'POST', path = '/responses' } = {}) {
  const headers = { 'accept-encoding': ACCEPT_ENCODING };
  if (method === 'POST') headers['content-length'] = REQUEST_BODY.length;
  const request = http.request({ hostname: '127.0.0.1', port, path, method, headers, agent: false });
  const response = once(request, 'response');
  request.end(method === 'POST' ? REQUEST_BODY : undefined);
  return (await response)[0];
}

function responseHeaders(length, contentType, contentEncoding) {
  const headers = { 'content-length': length, 'x-upstream-end-to-end': END_TO_END };
  if (contentType !== undefined) headers['content-type'] = contentType;
  if (contentEncoding !== undefined) headers['content-encoding'] = contentEncoding;
  return headers;
}

function assertHeaders(incoming, status, headers) {
  assert.equal(incoming.statusCode, status);
  assert.equal(incoming.headers['content-type'], headers['content-type']);
  assert.equal(incoming.headers['content-encoding'], headers['content-encoding']);
  assert.equal(incoming.headers['content-length'], String(headers['content-length']));
  assert.equal(incoming.headers['x-upstream-end-to-end'], END_TO_END);
}

async function collect(incoming) {
  const chunks = [];
  for await (const chunk of incoming) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function exchange(t, {
  status = 200, contentType, contentEncoding, body = TERMINAL, method = 'POST', path = '/responses',
}) {
  const headers = responseHeaders(body.length, contentType, contentEncoding);
  const { port, close, requests, observations } = await fixture(t, (_req, res) => res.writeHead(status, headers).end(body));
  const incoming = await requestResponse(port, { method, path });
  assertHeaders(incoming, status, headers);
  assert.deepEqual(await collect(incoming), body);
  await close();
  assert.deepEqual(requests, [{ method, path, acceptEncoding: ACCEPT_ENCODING }]);
  assert.equal(observations.length, 1);
  assert.partialDeepStrictEqual(observations[0], { upstreamStatus: status, reason: null });
  return observations[0];
}

for (const [label, contentType, contentTypeClass] of [
  ['SSE', 'TEXT/Event-Stream  ; charset=utf-8', 'text/event-stream'],
  ['JSON', 'Application/JSON; charset=utf-8', 'application/json'],
  ['octet-stream', 'APPLICATION/OCTET-STREAM', 'application/octet-stream'],
  ['plain text', 'Text/Plain; charset=utf-8', 'text/plain'],
  ['HTML', 'Text/Html; charset=utf-8', 'text/html'],
  ['absent', undefined, 'missing'],
  ['empty', '', 'other'],
  ['unlisted', `application/x-private; key=${PRIVATE_PARAMETER}`, 'other'],
  ['malformed', 'missing', 'other'],
]) {
  test(`D49 credits a successful Responses POST with content type ${label}`, { timeout: 5000 }, async (t) => {
    const verdict = await exchange(t, { status: 201, contentType });
    assert.partialDeepStrictEqual(verdict, {
      completed: true, inspection: { media: 'sse', inspection: 'ok', contentTypeClass },
    });
    const persisted = persistableObservation(verdict);
    assert.deepEqual(persisted.inspection, verdict.inspection);
    assert.equal(persisted.inspection.contentTypeClass, contentTypeClass);
    const serialized = JSON.stringify(persisted);
    if (contentType) assert.equal(serialized.includes(JSON.stringify(contentType)), false);
    assert.equal(serialized.includes(PRIVATE_PARAMETER), false);
  });
}

test('D49 inspects the exact POST path with a query and preserves compressed representations', { timeout: 5000 }, async (t) => {
  for (const [coding, compress] of [['gzip', gzipSync], ['zstd', zstdCompressSync]]) {
    const verdict = await exchange(t, {
      path: '/responses?x=1', status: 299, contentEncoding: coding, body: compress(TERMINAL),
    });
    assert.partialDeepStrictEqual(verdict, {
      completed: true, inspection: { coding, media: 'sse', contentTypeClass: 'missing', inspection: 'ok' },
    });
  }
});

for (const [method, path] of [['GET', '/responses'], ['POST', '/responses/'], ['POST', '/responsesx']]) {
  test(`D49 preserves the content-type rule for ${method} ${path}`, { timeout: 5000 }, async (t) => {
    const mislabeled = await exchange(t, { method, path, contentType: 'application/json' });
    assert.partialDeepStrictEqual(mislabeled, {
      completed: false, inspection: { media: 'other', contentTypeClass: 'application/json', inspection: 'not-sse' },
    });
    const labeled = await exchange(t, { method, path, contentType: 'text/event-stream' });
    assert.partialDeepStrictEqual(labeled, {
      completed: true, inspection: { media: 'sse', contentTypeClass: 'text/event-stream', inspection: 'ok' },
    });
  });
}

test('D49 preserves the media branch and withholds D48 credit for non-2xx POST responses', { timeout: 5000 }, async (t) => {
  for (const [contentType, media, inspection, wireBytes] of [
    ['text/event-stream', 'sse', 'incomplete', TERMINAL.length],
    ['text/plain', 'other', 'not-sse', 0],
  ]) {
    const verdict = await exchange(t, { status: 300, contentType });
    assert.partialDeepStrictEqual(verdict, {
      completed: false, inspection: { media, contentTypeClass: contentType, inspection, wireBytes, frames: 0 },
    });
  }
});

for (const [name, contentType, body, contentEncoding, inspection] of [
  ['ordinary JSON', 'application/json', Buffer.from('{"text":"résumé"}', 'utf8'), undefined, 'incomplete'],
  ['ordinary HTML', 'text/html', Buffer.from('<p>résumé</p>', 'utf8'), undefined, 'incomplete'],
  ['terminal-looking delta', 'text/plain',
    Buffer.from('data: {"type":"response.output_text.delta","text":"response.completed"}\n\n', 'utf8'), undefined, 'incomplete'],
  ['malformed data', undefined, Buffer.from('data: {bad}\n\n', 'utf8'), undefined, 'incomplete'],
  ['unsupported coding', 'application/octet-stream', TERMINAL, 'unknown-coding', 'unsupported'],
  ['corrupt coding', 'application/octet-stream', TERMINAL, 'gzip', 'decode-error'],
  ['unterminated event', undefined, TERMINAL.subarray(0, -1), undefined, 'incomplete'],
]) {
  test(`D49 relays ${name} without D48 credit`, { timeout: 5000 }, async (t) => {
    const verdict = await exchange(t, { status: 202, contentType, contentEncoding, body });
    assert.partialDeepStrictEqual(verdict, {
      completed: false, inspection: {
        media: 'sse', contentTypeClass: contentType ?? 'missing', inspection, wireBytes: body.length,
        ackedBytes: body.length, recognized: false,
      },
    });
  });
}

test('D49 relays a terminal event whose acknowledgement arrives after D48 freezes the prefix', { timeout: 5000 }, async (t) => {
  const headers = responseHeaders(TERMINAL.length, 'application/json');
  const { port, close, requests, observations } = await fixture(t, (_req, res) => res.writeHead(200, headers).end(TERMINAL));
  const write = http.ServerResponse.prototype.write;
  const late = [];
  // D48 requires an acknowledgement before close even when the real client received all the bytes.
  t.mock.method(http.ServerResponse.prototype, 'write', function (chunk, ...args) {
    if (this.socket?.localPort === port && typeof args.at(-1) === 'function') {
      const callback = args.pop();
      args.push((error) => late.push(() => callback(error)));
    }
    return write.call(this, chunk, ...args);
  });
  const incoming = await requestResponse(port);
  assertHeaders(incoming, 200, headers);
  assert.deepEqual(await collect(incoming), TERMINAL);
  await close();
  assert.deepEqual(requests, [{ method: 'POST', path: '/responses', acceptEncoding: ACCEPT_ENCODING }]);
  assert.ok(late.length > 0);
  late.forEach((ack) => ack());
  assert.equal(observations.length, 1);
  assert.partialDeepStrictEqual(observations[0], {
    completed: false, reason: null, inspection: {
      contentTypeClass: 'application/json', media: 'sse', wireBytes: TERMINAL.length, ackedBytes: 0,
      writeStateAtClose: 'pending', inspection: 'incomplete',
    },
  });
});

test('D49 omits the content-type class on refusal and failure before upstream headers', { timeout: 5000 }, async (t) => {
  const { port, close, requests, observations } = await fixture(t, (req) => req.socket.destroy());
  for (const [path, status] of [['http://127.0.0.1/responses', 400], ['/responses', 502]]) {
    const incoming = await requestResponse(port, { path });
    assert.equal(incoming.statusCode, status);
    await collect(incoming);
  }
  await close();
  assert.deepEqual(requests, [{ method: 'POST', path: '/responses', acceptEncoding: ACCEPT_ENCODING }]);
  assert.deepEqual(observations.map(({ upstreamStatus, reason }) => [upstreamStatus, reason]), [
    [null, 'invalid-path'], [null, 'upstream-error'],
  ]);
  for (const verdict of observations) {
    assert.equal(Object.hasOwn(verdict.inspection, 'contentTypeClass'), false);
    assert.equal(Object.hasOwn(persistableObservation(verdict).inspection, 'contentTypeClass'), false);
  }
});

test('D49 bounds HTML inspection while relaying all bytes with slow-client backpressure', { timeout: 15000 }, async (t) => {
  const block = Buffer.from(`<!--${'x'.repeat(64 * 1024 - 9)}-->\n\n`, 'utf8');
  const prefix = Buffer.from('<!doctype html><html><body>\n', 'utf8');
  const suffix = Buffer.from('</body></html>', 'utf8');
  const repeats = Math.ceil(MAX_BODY_BYTES / block.length) + 32;
  const length = prefix.length + repeats * block.length + suffix.length;
  const headers = responseHeaders(length, 'text/html');
  function* html() {
    yield prefix;
    for (let index = 0; index < repeats; index++) yield block;
    yield suffix;
  }
  const { port, upstreamPort, close, requests, observations } = await fixture(t, (_req, res) => {
    const source = Readable.from(html(), { objectMode: false });
    res.once('close', () => source.destroy());
    source.pipe(res.writeHead(200, headers));
  });
  let upstream;
  const pause = http.IncomingMessage.prototype.pause;
  t.mock.method(http.IncomingMessage.prototype, 'pause', function () {
    if (this.socket?.remotePort === upstreamPort) upstream = this;
    return pause.call(this);
  });
  const client = await requestResponse(port);
  assertHeaders(client, 200, headers);
  // D49 puts this large non-SSE body on the explicit write path, where a paused client must stall upstream reads.
  client.pause();
  let stalled = false;
  for (let attempt = 0; attempt < 40 && !stalled; attempt++) {
    const bytesRead = upstream?.socket.bytesRead;
    await delay(25, undefined, { signal: t.signal });
    stalled = bytesRead > 0 && upstream.isPaused() && !upstream.readableEnded && upstream.socket.bytesRead === bytesRead;
  }
  assert.ok(stalled, 'the observer must pause upstream reads while the client is paused');

  const expected = createHash('sha256');
  for (const chunk of html()) expected.update(chunk);
  const received = createHash('sha256');
  let bytes = 0;
  const readBatch = 2 * 1024 * 1024;
  let nextPause = readBatch;
  for await (const chunk of client) {
    received.update(chunk);
    bytes += chunk.length;
    if (bytes >= nextPause) {
      nextPause += readBatch;
      await delay(2, undefined, { signal: t.signal });
    }
  }
  assert.equal(bytes, length);
  assert.equal(received.digest('hex'), expected.digest('hex'));
  await close();
  assert.deepEqual(requests, [{ method: 'POST', path: '/responses', acceptEncoding: ACCEPT_ENCODING }]);
  assert.equal(observations.length, 1);
  assert.partialDeepStrictEqual(observations[0], {
    completed: false, reason: null, inspection: {
      contentTypeClass: 'text/html', media: 'sse', inspection: 'bound-exceeded', wireBytes: length, ackedBytes: length,
      frames: Math.floor((MAX_BODY_BYTES - prefix.length) / block.length), recognized: false,
    },
  });
});
