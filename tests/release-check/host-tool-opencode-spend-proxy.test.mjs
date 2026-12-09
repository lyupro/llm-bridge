/** Verifies the Plan_84 D14 proxy with independent loopback ingress and a durable ledger. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { Agent, createServer, request, Server } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { startAnthropicFixture } from '../../scripts/release-check/host-tool-opencode-anthropic.mjs';
import { createManifest, openLedger } from '../../scripts/release-check/host-tool-opencode-spend-ledger.mjs';
import {
  boundHeaderNames, permitHeader, selectBoundHeaders, startSpendProxy,
} from '../../scripts/release-check/host-tool-opencode-spend-proxy.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const route = '/v1/messages?beta=true';
const marker = 'synthetic-proxy-private-marker';
const headers = {
  accept: 'text/event-stream',
  'anthropic-beta': 'probe-beta',
  'anthropic-version': '2023-06-01',
  'content-type': 'application/json',
  'x-api-key': marker,
  'user-agent': 'probe-hook',
};
const bodyBytes = Buffer.from(JSON.stringify({
  model: 'probe-model', max_tokens: 32, stream: true,
  tools: [{ name: 'run' }], messages: [{ role: 'user', content: marker }],
}));

async function localUpstream(t, handler = (_req, res) => res.end('received')) {
  const arrivals = [];
  const server = createServer((req, res) => {
    arrivals.push(req);
    handler(req, res);
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  let closed;
  const close = () => closed ??= new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  t.after(close);
  return { origin: `http://127.0.0.1:${server.address().port}`, arrivals, close };
}

function ledgerSetup(destination) {
  const file = path.join(makeTempTree('spend-proxy-'), 'spend.jsonl');
  const manifest = createManifest({
    runId: 'spend-proxy-test', destination, maxRequests: 12, maxCostMicros: 1_000,
    models: { 'probe-model': { maxInputTokens: 100, maxOutputTokens: 32 } },
    prices: { 'probe-model': { inputMicrosPerMillion: 1_000, outputMicrosPerMillion: 1_000 } },
  });
  const reopen = () => openLedger(file, manifest, { secret: Buffer.alloc(32, 7) });
  return { ledger: reopen(), manifest, reopen, file };
}

async function proxySetup(t, upstream, overrides) {
  const { ledger, manifest, reopen, file } = ledgerSetup(upstream);
  const options = { ledger, manifest, upstream, maxBodyBytes: bodyBytes.length, ...overrides };
  const proxy = await startSpendProxy(options);
  t.after(() => proxy.close());
  return { proxy, ledger, reopen, file, options };
}

function reserve(ledger, overrides) {
  const reservation = ledger.reserve({
    attempt: 'proxy-test', kind: 'main', method: 'POST', path: '/v1/messages', query: 'beta=true',
    bodyBytes, headers: selectBoundHeaders(headers), ...overrides,
  });
  assert.equal(reservation.ok, true, reservation.reason);
  return reservation.permit;
}

function openRequest(url, permit, { target = route, method = 'POST', requestHeaders = headers,
  bytes = bodyBytes, signal = AbortSignal.timeout(5_000) } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, {
      path: target, method, agent: false, signal,
      headers: { ...requestHeaders, ...(permit === undefined ? {} : { [permitHeader]: permit }) },
    }, resolve);
    outgoing.on('error', reject);
    outgoing.end(bytes);
  });
}

async function readBytes(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function send(...args) {
  const response = await openRequest(...args);
  return { status: response.statusCode, headers: response.headers, bytes: await readBytes(response) };
}

function assertError(response, status, reason) {
  assert.equal(response.status, status);
  assert.equal(response.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(response.bytes), {
    type: 'error', error: { type: 'permission_error', message: `probe-proxy: ${reason}` },
  });
}

test('D14 selects the same bound fields before and after the HTTP transport', () => {
  assert.equal(permitHeader, 'x-probe-permit');
  assert.deepEqual(boundHeaderNames, ['accept', 'anthropic-beta', 'anthropic-version', 'content-type']);
  assert.ok(Object.isFrozen(boundHeaderNames));
  const web = new Headers({ ...headers, [permitHeader]: 'omit', host: 'omit' });
  web.append('Anthropic-Beta', 'second-beta');
  const node = { ...headers, 'anthropic-beta': ['probe-beta', 'second-beta'] };
  const expected = {
    accept: 'text/event-stream', 'anthropic-beta': 'probe-beta, second-beta',
    'anthropic-version': '2023-06-01', 'content-type': 'application/json',
  };
  assert.deepEqual(selectBoundHeaders(node), expected);
  assert.deepEqual(selectBoundHeaders(web), expected);
  assert.deepEqual(selectBoundHeaders({ Accept: '', 'content-type': undefined }), { accept: '' });
});

test('a valid permit forwards exactly one request and the fixture SSE bytes unchanged', async (t) => {
  const fixtureOptions = { toolInput: { role: 'probe' }, titleText: 'Title', finalText: 'Final' };
  const fixture = await startAnthropicFixture(fixtureOptions);
  const baseline = await startAnthropicFixture(fixtureOptions);
  t.after(() => Promise.all([fixture.close(), baseline.close()]));
  const direct = await send(new URL(baseline.baseURL).origin);
  assert.equal(direct.status, 200);
  assert.match(direct.bytes.toString('utf8'), /event: message_stop\n/u);

  const { proxy, ledger, file } = await proxySetup(t, new URL(fixture.baseURL).origin);
  const permit = reserve(ledger);
  const forwarded = await send(proxy.url, permit);
  assert.equal(forwarded.status, 200);
  assert.equal(forwarded.headers['content-type'], 'text/event-stream');
  assert.deepEqual(forwarded.bytes, direct.bytes);
  assert.equal(fixture.arrivals.length, 1);
  assert.ok(fixture.arrivals[0].apiKeyPresent);
  assert.equal(proxy.arrivals(), 1);
  const decisions = proxy.decisions();
  assert.deepEqual(decisions, [
    { index: 1, method: 'POST', path: '/v1/messages', outcome: 'forwarded', upstreamStatus: 200 },
  ]);
  const journal = await readFile(file, 'utf8');
  for (const secret of [marker, permit]) {
    assert.ok(!JSON.stringify(decisions).includes(secret));
    assert.ok(!journal.includes(secret));
  }
});

test('preserves end-to-end fields and bytes while stripping permits and both hops’ transport fields', async (t) => {
  let received;
  const upstream = await localUpstream(t, async (req, res) => {
    received = await readBytes(req);
    res.writeHead(201, {
      connection: 'x-upstream-hop', 'x-upstream-hop': 'omit', 'keep-alive': 'timeout=1',
      'proxy-extra': 'omit', 'x-end-to-end': 'keep', 'content-type': 'text/plain',
    });
    res.end('forwarded');
  });
  const { proxy, ledger } = await proxySetup(t, upstream.origin);
  const target = '/v1/%6dessages?beta=%74rue&test=%2f';
  const permit = reserve(ledger, { method: 'PUT', path: '/v1/%6dessages', query: 'beta=%74rue&test=%2f' });
  const response = await send(proxy.url, permit, {
    target, method: 'PUT',
    requestHeaders: {
      ...headers, 'user-agent': 'probe-transport', host: 'omit.invalid',
      connection: 'keep-alive, x-client-hop', 'x-client-hop': 'omit', 'keep-alive': 'timeout=1',
      'proxy-extra': 'omit', te: 'trailers', trailer: 'x-trailer', 'transfer-encoding': 'chunked',
    },
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers['x-end-to-end'], 'keep');
  for (const name of ['x-upstream-hop', 'proxy-extra']) assert.equal(response.headers[name], undefined);
  // Node can advertise its own keep-alive timeout for the client hop.
  assert.notEqual(response.headers['keep-alive'], 'timeout=1');
  assert.equal(response.bytes.toString('utf8'), 'forwarded');
  assert.equal(upstream.arrivals.length, 1);
  const [arrival] = upstream.arrivals;
  assert.equal(arrival.method, 'PUT');
  assert.equal(arrival.url, target);
  assert.deepEqual(received, bodyBytes);
  assert.equal(arrival.headers.host, new URL(upstream.origin).host);
  assert.equal(arrival.headers['user-agent'], 'probe-transport');
  assert.equal(arrival.headers['x-api-key'], marker);
  for (const name of [permitHeader, 'keep-alive', 'proxy-extra', 'te', 'trailer', 'transfer-encoding', 'x-client-hop']) {
    assert.equal(arrival.headers[name], undefined);
  }
});

test('counts and refuses a request without a permit before any upstream arrival', async (t) => {
  const upstream = await localUpstream(t);
  const { proxy } = await proxySetup(t, upstream.origin);
  assertError(await send(proxy.url), 403, 'permit-missing');
  assert.equal(proxy.arrivals(), 1);
  assert.equal(upstream.arrivals.length, 0);
  assert.deepEqual(proxy.decisions(), [
    { index: 1, method: 'POST', path: '/v1/messages', outcome: 'permit-missing' },
  ]);
});

test('records ingress before a partial body completes and closes an open client socket', async (t) => {
  const upstream = await localUpstream(t);
  const listen = t.mock.method(Server.prototype, 'listen');
  const { proxy, ledger } = await proxySetup(t, upstream.origin);
  const [{ this: server, arguments: address }] = listen.mock.calls;
  assert.deepEqual(address, [0, '127.0.0.1']);
  const ingress = once(server, 'request', { signal: AbortSignal.timeout(5_000) });
  const client = request(proxy.url, { method: 'POST', path: route, agent: false, headers: {
    ...headers, [permitHeader]: reserve(ledger), 'content-length': bodyBytes.length,
  } });
  client.on('error', () => {});
  t.after(() => client.destroy());
  const disconnected = new Promise((resolve) => client.once('close', resolve));
  client.write(bodyBytes.subarray(0, 1));
  await ingress;
  assert.equal(proxy.arrivals(), 1);
  assert.equal(proxy.decisions()[0].outcome, null);
  const closing = proxy.close();
  assert.equal(proxy.close(), closing);
  await Promise.all([closing, disconnected]);
  assert.equal(proxy.decisions()[0].outcome, 'client-disconnected');
  assert.equal(ledger.summary().requestsConsumed, 0);
  assert.equal(upstream.arrivals.length, 0);
});

test('serial and concurrent replays allow at most one arrival per permit', async (t) => {
  const upstream = await localUpstream(t);
  const { proxy, ledger } = await proxySetup(t, upstream.origin);
  const first = reserve(ledger);
  assert.equal((await send(proxy.url, first)).status, 200);
  assertError(await send(proxy.url, first), 403, 'permit-replayed');
  assert.equal(upstream.arrivals.length, 1);

  const next = reserve(ledger);
  const concurrent = await Promise.all([send(proxy.url, next), send(proxy.url, next)]);
  assert.deepEqual(concurrent.map(({ status }) => status).sort(), [200, 403]);
  assertError(concurrent.find(({ status }) => status === 403), 403, 'permit-replayed');
  assert.equal(upstream.arrivals.length, 2);
  assert.equal(proxy.arrivals(), 4);
});

test('refuses a change to the body, method, path, query or a bound header', async (t) => {
  const upstream = await localUpstream(t);
  const { proxy, ledger } = await proxySetup(t, upstream.origin);
  const changed = Buffer.from(bodyBytes);
  changed[changed.indexOf(marker)] = 'S'.charCodeAt(0);
  for (const options of [
    { bytes: changed }, { method: 'PUT' }, { target: '/v1/changed?beta=true' },
    { target: '/v1/messages?beta=false' }, { requestHeaders: { ...headers, 'anthropic-beta': 'other' } },
  ]) {
    assertError(await send(proxy.url, reserve(ledger), options), 403, 'request-mismatch');
    assert.equal(upstream.arrivals.length, 0);
  }
  assert.equal(ledger.summary().requestsConsumed, 0);
});

test('blocks upstream redirects without forwarding Location or attempting the redirect', async (t) => {
  const upstream = await localUpstream(t, (req, res) => {
    res.writeHead(307, { location: '/second-attempt' }).end();
  });
  const { proxy, ledger } = await proxySetup(t, upstream.origin);
  const response = await send(proxy.url, reserve(ledger));
  assertError(response, 502, 'upstream-redirect');
  assert.equal(response.headers.location, undefined);
  assert.equal(upstream.arrivals.length, 1);
  assert.equal(proxy.decisions()[0].outcome, 'upstream-redirect');
  assert.equal(ledger.summary().requestsConsumed, 1);
});

test('an unreachable upstream causes one connection attempt per new permit and keeps the charge', async (t) => {
  const upstream = await localUpstream(t);
  const { proxy, ledger } = await proxySetup(t, upstream.origin);
  await upstream.close();
  const port = new URL(upstream.origin).port;
  const connect = t.mock.method(Agent.prototype, 'createConnection');
  const attempts = () => connect.mock.calls.filter(({ arguments: [options] }) => String(options.port) === port).length;
  const first = reserve(ledger);
  assertError(await send(proxy.url, first), 502, 'upstream-error');
  assert.equal(attempts(), 1);
  assertError(await send(proxy.url, first), 403, 'permit-replayed');
  assert.equal(attempts(), 1);
  assertError(await send(proxy.url, reserve(ledger)), 502, 'upstream-error');
  assert.equal(attempts(), 2);
  assert.deepEqual(ledger.summary(), { requestsReserved: 2, requestsConsumed: 2, costReservedMicros: 4 });
});

test('streams a partial event before completion and propagates abort without reopening upstream', async (t) => {
  const upstreamClosed = Promise.withResolvers();
  const event = 'event: message_start\ndata: {"type":"message_start"}\n\n';
  const upstream = await localUpstream(t, (req, res) => {
    res.once('close', upstreamClosed.resolve);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(event);
  });
  const { proxy, ledger } = await proxySetup(t, upstream.origin);
  const client = new AbortController();
  const response = await openRequest(proxy.url, reserve(ledger), {
    signal: AbortSignal.any([client.signal, AbortSignal.timeout(5_000)]),
  });
  try {
    assert.equal(response.statusCode, 200);
    let received = '';
    for await (const chunk of response) {
      received += chunk.toString('utf8');
      if (received.length >= event.length) {
        assert.equal(received, event);
        client.abort();
        break;
      }
    }
    assert.equal(received, event);
    await Promise.race([
      upstreamClosed.promise,
      new Promise((_, reject) => {
        AbortSignal.timeout(5_000).addEventListener('abort', () => reject(new Error('Upstream stayed open')));
      }),
    ]);
  } finally {
    client.abort();
  }
  assert.equal(upstream.arrivals.length, 1);
  assert.equal(proxy.arrivals(), 1);
  assert.equal(proxy.decisions()[0].outcome, 'forwarded');
});

test('refuses an oversized chunked body and a throwing ledger at the proxy', async (t) => {
  const upstream = await localUpstream(t);
  let consumes = 0;
  const { proxy, ledger } = await proxySetup(t, upstream.origin, {
    ledger: { consume() { consumes += 1; throw new Error(marker); } },
  });
  const permit = reserve(ledger);
  assertError(await send(proxy.url, permit, {
    bytes: Buffer.concat([bodyBytes, Buffer.from(' ')]),
    requestHeaders: { ...headers, 'transfer-encoding': 'chunked' },
  }), 403, 'body-too-large');
  assert.equal(consumes, 0);
  assertError(await send(proxy.url, permit), 403, 'ledger-unavailable');
  assert.equal(consumes, 1);
  assert.equal(upstream.arrivals.length, 0);
  assert.ok(!JSON.stringify(proxy.decisions()).includes(marker));
});

test('reopening the proxy and ledger preserves a consumed permit', async (t) => {
  const upstream = await localUpstream(t);
  const { proxy, ledger, reopen, options } = await proxySetup(t, upstream.origin);
  const permit = reserve(ledger);
  assert.equal((await send(proxy.url, permit)).status, 200);
  await proxy.close();
  await assert.rejects(send(proxy.url, permit), { code: 'ECONNREFUSED' });
  const restarted = await startSpendProxy({ ...options, ledger: reopen() });
  t.after(() => restarted.close());
  assertError(await send(restarted.url, permit), 403, 'permit-replayed');
  assert.equal(restarted.arrivals(), 1);
  assert.equal(upstream.arrivals.length, 1);
});

test('validates the manifest destination and loopback HTTP restriction before listening', async (t) => {
  const upstream = await localUpstream(t);
  const { ledger, manifest } = ledgerSetup(upstream.origin);
  for (const different of ['http://127.0.0.1:1', `${upstream.origin}/`, `${upstream.origin}/v1`]) {
    await assert.rejects(startSpendProxy({ ledger, manifest, upstream: different, maxBodyBytes: 64 }),
      /exact upstream origin/u);
  }
  for (const origin of ['http://192.0.2.1:8123', 'http://localhost:8123']) {
    await assert.rejects(startSpendProxy({ ledger, manifest: { destination: origin }, upstream: origin,
      maxBodyBytes: 64 }), /numeric loopback/u);
  }
});
