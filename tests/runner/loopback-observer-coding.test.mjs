/** Verifies D48 response coding, transport transparency, and settled observations over real loopback sockets. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { startLoopbackObserver } from '../../src/home/lib/runner/loopback-observer.mjs';

const TERMINAL = Buffer.from('data: {"type":"response.completed","id":"SYNTHETIC-RESPONSE-ID"}\n\n', 'utf8');
const ACCEPT_ENCODING = 'zstd,gzip';
const PRIVATE_HEADER = 'SYNTHETIC-UPSTREAM-HEADER';
const CODINGS = [
  ['gzip', zlib.gzipSync, zlib.createGzip, zlib.createGunzip],
  ['zstd', zlib.zstdCompressSync, zlib.createZstdCompress, zlib.createZstdDecompress],
];

async function fixture(t, respond) {
  const server = http.createServer((request, response) => {
    request.resume();
    respond(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const observations = [];
  const observed = Promise.withResolvers();
  const observer = await startLoopbackObserver({
    upstreamBase: `http://127.0.0.1:${server.address().port}`,
    onObservation(value) {
      if (value.phase === 'response') {
        observations.push(value);
        observed.resolve(value);
      }
    },
  });
  t.after(observer.close);
  return { ...observer, observations, observed: observed.promise };
}

async function response(port, path = '/responses') {
  const request = http.get({
    hostname: '127.0.0.1', port, path, agent: false, headers: { 'accept-encoding': ACCEPT_ENCODING },
  });
  const [incoming] = await once(request, 'response');
  return incoming;
}

async function collect(stream) {
  const parts = [];
  for await (const bytes of stream) parts.push(bytes);
  return Buffer.concat(parts);
}

for (const [coding, compress, encoder, decoder] of CODINGS) {
  test(`relays the original ${coding} representation and negotiation while proving D48 completion`, { timeout: 5000 }, async (t) => {
    const body = compress(TERMINAL);
    let accept;
    const { port, close, observations } = await fixture(t, (req, res) => {
      accept = req.headers['accept-encoding'];
      res.writeHead(201, {
        'content-type': 'text/event-stream; charset=utf-8', 'content-encoding': coding,
        'content-length': body.length, 'x-upstream-end-to-end': PRIVATE_HEADER,
      }).end(body);
    });
    const incoming = await response(port);
    assert.equal(incoming.statusCode, 201);
    assert.equal(incoming.headers['content-encoding'], coding);
    assert.equal(incoming.headers['content-length'], String(body.length));
    assert.equal(incoming.headers['x-upstream-end-to-end'], PRIVATE_HEADER);
    assert.equal(accept, ACCEPT_ENCODING);
    assert.deepEqual(await collect(incoming), body);
    await close();
    assert.deepEqual(observations, [{
      seq: 1, phase: 'response', upstreamStatus: 201, reason: null, completed: true,
      inspection: {
        coding, media: 'sse', contentTypeClass: 'text/event-stream',
        wireBytes: body.length, ackedBytes: body.length, frames: 1, oversizedFrames: 0,
        rejectedFrames: 0, recognized: true, writeStateAtClose: 'flushed', inspection: 'ok',
      },
    }]);
    assert.equal(JSON.stringify(observations).includes('SYNTHETIC-'), false);
  });

  test(`credits a client abort after decoding a flushed ${coding} terminal event from an open upstream`, { timeout: 5000 }, async (t) => {
    const upstreamClosed = Promise.withResolvers();
    const { port, close, observed, observations } = await fixture(t, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': coding });
      const stream = encoder();
      res.once('close', () => {
        stream.destroy();
        upstreamClosed.resolve(res.writableEnded);
      });
      stream.pipe(res);
      stream.write(TERMINAL);
      // D48 allows a decodable prefix while upstream is still sending the coded stream.
      stream.flush();
    });
    const incoming = await response(port);
    const plaintext = incoming.pipe(decoder());
    t.after(() => plaintext.destroy());
    let received = Buffer.alloc(0);
    for await (const bytes of plaintext) {
      received = Buffer.concat([received, bytes]);
      if (received.length >= TERMINAL.length) {
        incoming.destroy();
        break;
      }
    }
    assert.deepEqual(received, TERMINAL);
    assert.equal(await upstreamClosed.promise, false);
    const verdict = await observed;
    await close();
    assert.deepEqual(observations, [verdict]);
    assert.partialDeepStrictEqual(verdict, {
      reason: 'client-aborted', completed: true,
      inspection: { coding, recognized: true, writeStateAtClose: 'flushed', inspection: 'ok' },
    });
  });
}

test('relays compressed non-2xx, non-SSE, and corrupt SSE responses without awarding completion', { timeout: 5000 }, async (t) => {
  const corrupt = Buffer.from('SYNTHETIC-INVALID-COMPRESSION', 'utf8');
  const cases = [
    [429, 'text/event-stream', zlib.gzipSync(TERMINAL), 'sse', 'incomplete'],
    [200, 'application/json', zlib.gzipSync(TERMINAL), 'other', 'not-sse'],
    [200, 'text/event-stream', corrupt, 'sse', 'decode-error'],
  ];
  const { port, close, observations } = await fixture(t, (req, res) => {
    const [status, type, body] = cases[Number(req.url.slice(1))];
    res.writeHead(status, { 'content-type': type, 'content-encoding': 'gzip' }).end(body);
  });
  for (const [index, [status, type, body]] of cases.entries()) {
    const incoming = await response(port, `/${index}`);
    assert.equal(incoming.statusCode, status);
    assert.equal(incoming.headers['content-type'], type);
    assert.deepEqual(await collect(incoming), body);
  }
  await close();
  assert.equal(observations.length, cases.length);
  for (const [index, [status, , , media, inspection]] of cases.entries()) {
    assert.partialDeepStrictEqual(observations[index], {
      seq: index + 1, completed: false, upstreamStatus: status, reason: null,
      inspection: { coding: 'gzip', media, inspection },
    });
  }
  assert.equal(JSON.stringify(observations).includes('SYNTHETIC-'), false);
});

test('resumes compressed relay after downstream backpressure without losing acknowledged bytes', { timeout: 5000 }, async (t) => {
  const createServer = http.createServer;
  const write = http.ServerResponse.prototype.write;
  let drains = 0;
  // D48 preserves real write/drain backpressure even while the decoder processes its own queued copy.
  t.mock.method(http, 'createServer', (handler) => createServer({ highWaterMark: 1024 }, handler));
  const delta = Buffer.from(`data: {"type":"delta","text":"${'x'.repeat(192 * 1024)}"}\n\n`, 'utf8');
  const body = zlib.gzipSync(Buffer.concat([delta, TERMINAL]), { level: 0 });
  const { port, close, observations } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' }).end(body);
  });
  t.mock.method(http.ServerResponse.prototype, 'write', function (...args) {
    const accepted = write.apply(this, args);
    if (!accepted && this.socket?.localPort === port) this.once('drain', () => drains++);
    return accepted;
  });
  assert.deepEqual(await collect(await response(port)), body);
  await close();
  assert.ok(drains > 0);
  assert.equal(observations.length, 1);
  assert.partialDeepStrictEqual(observations[0], {
    completed: true, inspection: { coding: 'gzip', ackedBytes: body.length, frames: 2, inspection: 'ok' },
  });
});

test('observer close waits for every open compressed response to publish its settled observation', { timeout: 5000 }, async (t) => {
  const body = zlib.gzipSync(TERMINAL.subarray(0, -1));
  const { port, close, observations } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' }).write(body);
  });
  const clients = await Promise.all([response(port), response(port)]);
  await Promise.all(clients.map(async (client) => {
    const [chunk] = await once(client, 'data');
    assert.deepEqual(chunk, body);
  }));
  assert.deepEqual(observations, []);
  await close();
  assert.deepEqual(observations.map(({ seq }) => seq).sort(), [1, 2]);
  for (const verdict of observations) {
    assert.partialDeepStrictEqual(verdict, {
      reason: 'client-aborted', completed: false,
      inspection: { coding: 'gzip', ackedBytes: body.length, recognized: false, inspection: 'incomplete' },
    });
  }
});
