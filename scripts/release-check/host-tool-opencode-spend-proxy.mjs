/** Consumes Plan_84 D14 permits before opening the probe's upstream HTTP request. */
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const loopback = '127.0.0.1';
export const permitHeader = 'x-probe-permit';
export const boundHeaderNames = Object.freeze(['accept', 'anthropic-beta', 'anthropic-version', 'content-type']);

export function selectBoundHeaders(headers) {
  // D14 binds the shared wire fields. Transport framing and defaults can change after the hook.
  const entries = headers instanceof Headers
    ? boundHeaderNames.filter((name) => headers.has(name)).map((name) => [name, headers.get(name)])
    : Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]);
  return Object.fromEntries(entries
    .filter(([name, value]) => boundHeaderNames.includes(name) && value !== undefined)
    .map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value]));
}

const hopByHop = new Set(['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const consumeFailures = new Set([
  'ledger-corrupt', 'ledger-locked', 'permit-expired', 'permit-invalid',
  'permit-replayed', 'permit-unknown', 'request-mismatch',
]);

function connectionFields(headers) {
  // Connection can designate additional hop-specific fields on either side of the proxy.
  return new Set((headers.connection ?? '').toLowerCase().split(',').map((name) => name.trim()));
}

function endToEndHeaders(headers) {
  const nominated = connectionFields(headers);
  return Object.fromEntries(Object.entries(headers)
    .filter(([name]) => !hopByHop.has(name) && !name.startsWith('proxy-') && !nominated.has(name)));
}

function upstreamTarget(upstream, manifest) {
  const target = new URL(upstream);
  if (upstream !== target.origin || upstream !== manifest?.destination) {
    throw new TypeError('Expected the exact upstream origin from the ledger manifest');
  }
  const hostname = target.hostname.replace(/^\[|\]$/gu, '');
  const tls = target.protocol === 'https:';
  // An exact URL origin has a canonical hostname, so the 127/8 check cannot match a DNS name.
  const numericLoopback = /^127(?:\.\d{1,3}){3}$/u.test(hostname) || hostname === '::1';
  if (!tls && (target.protocol !== 'http:' || !numericLoopback)) {
    throw new TypeError('Expected HTTPS or HTTP on numeric loopback');
  }
  return { target, hostname, tls };
}

function refuse(response, decision, reason, status = 403) {
  decision.outcome ??= reason;
  if (response.destroyed) return;
  // The arbiter requires a local denial that the adapter will not retry.
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({
    type: 'error', error: { type: 'permission_error', message: `probe-proxy: ${reason}` },
  }));
}

async function readBody(request, maxBodyBytes) {
  const chunks = [];
  let bytes = 0;
  // For an oversized upload, leave the socket writable long enough to return the local 403.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

async function consumePermit(ledger, request) {
  try {
    const result = await ledger.consume(request);
    if (result?.ok === true) return null;
    if (result?.ok === false && consumeFailures.has(result.reason)) return result.reason;
  } catch {
    // The arbiter treats uncertain consumption as a stop. Exception text can contain private data.
  }
  return 'ledger-unavailable';
}

function forward({ target, hostname, tls }, request, response, decision, bodyBytes) {
  const headers = endToEndHeaders(request.headers);
  delete headers[permitHeader];
  headers.host = target.host;
  // The incoming transfer encoding belongs to the first hop. Frame the same bytes on this hop.
  if (bodyBytes.length > 0) headers['content-length'] = bodyBytes.length;

  const onError = () => {
    if (response.headersSent) response.destroy();
    else refuse(response, decision, 'upstream-error', 502);
  };
  try {
    // D14 opens one direct request only after the durable consume. A fresh agent also prevents
    // reuse of a stale pooled socket. The fixed TLS origin always uses certificate verification.
    const send = tls ? httpsRequest : httpRequest;
    const outgoing = send({
      hostname, port: target.port, method: request.method, path: request.url, headers, agent: false,
      ...(tls ? { rejectUnauthorized: true } : {}),
    }, (incoming) => {
      if (incoming.statusCode >= 300 && incoming.statusCode < 400) {
        incoming.destroy();
        return refuse(response, decision, 'upstream-redirect', 502);
      }
      decision.outcome = 'forwarded';
      decision.upstreamStatus = incoming.statusCode;
      incoming.on('error', () => response.destroy());
      response.writeHead(incoming.statusCode, endToEndHeaders(incoming.headers));
      // The arbiter's interruption check depends on the client seeing headers and SSE promptly.
      response.flushHeaders();
      incoming.pipe(response);
    });
    outgoing.on('error', onError);
    response.once('close', () => {
      if (!response.writableFinished) outgoing.destroy();
    });
    outgoing.end(bodyBytes);
  } catch {
    onError();
  }
}

export async function startSpendProxy({ ledger, manifest, upstream, maxBodyBytes }) {
  const destination = upstreamTarget(upstream, manifest);
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new TypeError('Expected a nonnegative safe integer for maxBodyBytes');
  }

  const decisions = [];
  const sockets = new Set();
  const server = createServer(async (request, response) => {
    // The arbiter counts ingress independently of body parsing, admission and upstream arrival.
    const decision = { index: decisions.length + 1, method: request.method, path: '', outcome: null };
    decisions.push(decision);
    const separator = request.url.indexOf('?');
    decision.path = separator === -1 ? request.url : request.url.slice(0, separator);
    const query = separator === -1 ? '' : request.url.slice(separator + 1);
    response.once('close', () => { decision.outcome ??= 'client-disconnected'; });

    let bodyBytes;
    try {
      bodyBytes = await readBody(request, maxBodyBytes);
    } catch {
      decision.outcome ??= 'client-disconnected';
      response.destroy();
      return;
    }
    if (bodyBytes === null) {
      response.setHeader('connection', 'close');
      return refuse(response, decision, 'body-too-large');
    }
    // Plan_84 D15, arbiter pre-mortem item 2: hop filtering would remove a nominated bound field
    // after consumption. Refuse nominations of bound fields and the permit before that charge.
    const nominated = connectionFields(request.headers);
    if (nominated.has(permitHeader) || boundHeaderNames.some((name) => nominated.has(name))) {
      return refuse(response, decision, 'connection-binds-header');
    }
    const permit = request.headers[permitHeader];
    if (permit === undefined) return refuse(response, decision, 'permit-missing');
    const reason = await consumePermit(ledger, {
      permit, method: request.method, path: decision.path, query, bodyBytes,
      headers: selectBoundHeaders(request.headers), now: Date.now(),
    });
    if (reason !== null) return refuse(response, decision, reason);
    if (!response.destroyed) forward(destination, request, response, decision, bodyBytes);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  await once(server.listen(0, loopback), 'listening');
  let closing;
  return {
    url: `http://${loopback}:${server.address().port}`,
    arrivals: () => decisions.length,
    decisions: () => decisions.map((decision) => ({ ...decision })),
    close() {
      return closing ??= new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}
