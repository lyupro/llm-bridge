/** Verifies the Plan_84 spend proxy binds permits to the request as received over HTTP. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  boundHeaderNames, permitHeader, selectBoundHeaders,
} from '../../scripts/release-check/host-tool-opencode-spend-proxy.mjs';
import {
  assertError, bodyBytes, headers, localUpstream, marker, proxySetup, reserve, send,
} from './host-tool-opencode-spend-proxy-fixtures.mjs';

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

test('refuses Connection nominations of bound fields or the permit before consumption', async (t) => {
  const upstream = await localUpstream(t);
  const { proxy, ledger } = await proxySetup(t, upstream.origin);
  const permit = reserve(ledger);
  for (const connection of ['anthropic-version', 'keep-alive, Anthropic-Beta', ['keep-alive', 'X-Probe-Permit']]) {
    assertError(await send(proxy.url, permit, { requestHeaders: { ...headers, connection } }),
      403, 'connection-binds-header');
  }
  assert.equal(upstream.arrivals.length, 0);
  assert.equal(ledger.summary().requestsConsumed, 0);
  assert.equal((await send(proxy.url, permit)).status, 200);
  assert.equal(upstream.arrivals.length, 1);
});

test('allows Connection keep-alive alone', async (t) => {
  const upstream = await localUpstream(t);
  const { proxy, ledger } = await proxySetup(t, upstream.origin);
  const requestHeaders = { ...headers, connection: 'keep-alive' };
  assert.equal((await send(proxy.url, reserve(ledger), { requestHeaders })).status, 200);
});

test('consumes and forwards the raw query without reserialization', async (t) => {
  const upstream = await localUpstream(t);
  const { proxy, ledger } = await proxySetup(t, upstream.origin);
  const query = 'z=%2f&z=%2F&q=a+b&empty';
  const target = `/v1/messages?${query}`;
  assert.equal((await send(proxy.url, reserve(ledger, { query }), { target })).status, 200);
  assert.equal(upstream.arrivals[0].url, target);
  assert.equal(ledger.summary().requestsConsumed, 1);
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
