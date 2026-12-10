/** Provides loopback upstreams, real ledgers, and request helpers for the Plan_84 spend-proxy tests. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import path from 'node:path';
import { createManifest, openLedger } from '../../scripts/release-check/host-tool-opencode-spend-ledger.mjs';
import {
  permitHeader, selectBoundHeaders, startSpendProxy,
} from '../../scripts/release-check/host-tool-opencode-spend-proxy.mjs';
import { makeTempTree } from '../temp-tree.mjs';

export const route = '/v1/messages?beta=true';
export const marker = 'synthetic-proxy-private-marker';
export const headers = {
  accept: 'text/event-stream',
  'anthropic-beta': 'probe-beta',
  'anthropic-version': '2023-06-01',
  'content-type': 'application/json',
  'x-api-key': marker,
  'user-agent': 'probe-hook',
};
export const bodyBytes = Buffer.from(JSON.stringify({
  model: 'probe-model', max_tokens: 32, stream: true,
  tools: [{ name: 'run' }], messages: [{ role: 'user', content: marker }],
}));

export async function localUpstream(t, handler = (_req, res) => res.end('received')) {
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

export function ledgerSetup(destination) {
  const file = path.join(makeTempTree('spend-proxy-'), 'spend.jsonl');
  const manifest = createManifest({
    runId: 'spend-proxy-test', destination, maxRequests: 12, maxCostMicros: 1_000,
    models: { 'probe-model': { maxInputTokens: 100, maxOutputTokens: 32 } },
    prices: { 'probe-model': { inputMicrosPerMillion: 1_000, outputMicrosPerMillion: 1_000 } },
  });
  const reopen = () => openLedger(file, manifest, { secret: Buffer.alloc(32, 7) });
  return { ledger: reopen(), manifest, reopen, file };
}

export async function proxySetup(t, upstream, overrides) {
  const { ledger, manifest, reopen, file } = ledgerSetup(upstream);
  const options = { ledger, manifest, upstream, maxBodyBytes: bodyBytes.length, ...overrides };
  const proxy = await startSpendProxy(options);
  t.after(() => proxy.close());
  return { proxy, ledger, reopen, file, options };
}

export function reserve(ledger, overrides) {
  const reservation = ledger.reserve({
    attempt: 'proxy-test', kind: 'main', method: 'POST', path: '/v1/messages', query: 'beta=true',
    bodyBytes, headers: selectBoundHeaders(headers), ...overrides,
  });
  assert.equal(reservation.ok, true, reservation.reason);
  return reservation.permit;
}

export function openRequest(url, permit, { target = route, method = 'POST', requestHeaders = headers,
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

export async function readBytes(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export async function send(...args) {
  const response = await openRequest(...args);
  return { status: response.statusCode, headers: response.headers, bytes: await readBytes(response) };
}

export function assertError(response, status, reason) {
  assert.equal(response.status, status);
  assert.equal(response.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(response.bytes), {
    type: 'error', error: { type: 'permission_error', message: `probe-proxy: ${reason}` },
  });
}
