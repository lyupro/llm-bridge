/** Relays one Codex attempt over HTTP while observing Responses requests and SSE completion in memory. */
import http from 'node:http';
import https from 'node:https';
import {
  MAX_BODY_BYTES, decodeRequestBody, observationSummary, toolOutputsFromRequest,
} from './responses-request-decoder.mjs';
import {
  classifyContentType, createSseCompletionTracker, NO_RESPONSE_INSPECTION, persistableInspection,
} from './loopback-sse-completion.mjs';
const ENCODINGS = new Set(['identity', 'gzip', 'deflate', 'br', 'zstd']);
// Codex 0.175 direct shell tools and their argument keys (Plan_85 "Разведка исходников Codex 0.175.0").
const KNOWN_TOOL_NAMES = new Set(['exec_command', 'write_stdin', 'shell', 'exec']);
const KNOWN_ARG_KEYS = new Set([
  'cmd', 'command', 'workdir', 'yield_time_ms', 'max_output_tokens', 'shell', 'login', 'tty',
  'sandbox_permissions', 'justification', 'session_id', 'chars', 'timeout_ms',
]);
const HOP_HEADERS =new Set(['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function upstreamUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    // URL parsing errors can contain the supplied URL, including credentials.
    throw new TypeError('invalid-upstream-base');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) {
    throw new TypeError('invalid-upstream-base');
  }
  return url;
}

function forwardHeaders(headers, request = false) {
  const excluded = new Set(HOP_HEADERS);
  for (const token of (headers.connection ?? '').split(',')) excluded.add(token.trim().toLowerCase());
  if (request) excluded.add('host');
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !excluded.has(name) && !name.startsWith('proxy-')));
}

function requestObservation(req, seq) {
  const encoding = req.headers['content-encoding']?.trim().toLowerCase() || 'identity';
  return {
    seq,
    method: req.method,
    // Query parameters can carry secrets and are only needed on the wire.
    path: req.url.startsWith('/') || req.url === '*' ? req.url.split('?', 1)[0] : null,
    bodyBytes: 0,
    contentEncoding: ENCODINGS.has(encoding) ? encoding : 'unsupported',
    decoded: { ok: false, reason: null },
    previousResponseId: null,
    items: [],
  };
}

function decodeObservation(observation, body, encoding) {
  if (observation.method === 'GET' && body.length === 0 && observation.path !== '/responses') {
    observation.auxiliary = true;
    observation.decoded = { ok: true, reason: 'no-body' };
    return;
  }
  const bodyResult = decodeRequestBody(body, encoding);
  const result = bodyResult.ok ? toolOutputsFromRequest(bodyResult.json) : bodyResult;
  observation.decoded = { ok: result.ok, reason: result.reason ?? null };
  if (result.ok) {
    observation.previousResponseId = result.previousResponseId;
    observation.items = result.items;
    observation.calls = result.calls;
    observation.itemTypes = result.itemTypes;
  }
}

function forwardRequest(req, res, base, seq, emit, open) {
  const observation = requestObservation(req, seq);
  const chunks = [];
  let upstream;
  let upstreamStatus = null;
  let requestObserved = false;
  let responseObserved = false;
  let tracker;
  const { promise: settled, resolve: resolveSettlement } = Promise.withResolvers();
  open.set(settled, () => {
    if (!responseObserved) clientAborted();
  });

  function observeRequest() {
    requestObserved = true;
    emit(observation);
  }

  function finish(reason) {
    if (responseObserved) return;
    responseObserved = true;
    const inspection = tracker?.close({ ended: reason === null });
    if (!requestObserved) {
      observation.decoded.reason = reason;
      observeRequest();
    }
    function publish(diagnostics) {
      emit({ seq, phase: 'response', upstreamStatus, reason, completed: diagnostics.inspection === 'ok', inspection: diagnostics });
      open.delete(settled);
      resolveSettlement();
    }
    if (inspection) inspection.then(publish);
    else publish(NO_RESPONSE_INSPECTION);
  }

  function rejectBody(status, reason, message) {
    chunks.length = 0;
    finish(reason);
    res.writeHead(status, { connection: 'close', 'content-type': 'text/plain' }).end(message);
  }

  function clientAborted() {
    chunks.length = 0;
    finish('client-aborted');
    upstream?.destroy();
  }

  function upstreamFailed() {
    if (responseObserved) return;
    finish(upstreamStatus === null ? 'upstream-error' : 'response-aborted');
    if (res.headersSent) res.destroy();
    else res.writeHead(502, { 'content-type': 'text/plain' }).end('Bad Gateway');
  }

  function streamResponse(incoming) {
    incoming.on('error', upstreamFailed);
    incoming.once('close', () => {
      if (!incoming.readableEnded) upstreamFailed();
    });
    if (responseObserved) {
      incoming.destroy();
      return;
    }
    upstreamStatus = incoming.statusCode;
    res.writeHead(upstreamStatus, forwardHeaders(incoming.headers));
    const contentTypeClass = classifyContentType(incoming.headers['content-type']);
    const successful = upstreamStatus >= 200 && upstreamStatus < 300;
    // D49 matches Codex's successful Responses reader even when upstream omits or mislabels the media type.
    const inspectAsSse = contentTypeClass === 'text/event-stream' ||
      (successful && observation.method === 'POST' && observation.path === '/responses');
    tracker = createSseCompletionTracker({
      contentEncoding: incoming.headers['content-encoding'], contentTypeClass, inspectAsSse, successful,
    });
    if (!inspectAsSse) {
      incoming.once('end', () => finish(null));
      incoming.pipe(res);
      return;
    }

    res.once('finish', () => finish(null));
    res.on('drain', () => incoming.resume());
    incoming.once('end', () => res.end());
    incoming.on('data', (chunk) => {
      if (responseObserved) return;
      const frameEnd = tracker.split(chunk);
      if (!frameEnd) {
        if (!res.write(chunk, tracker.write(chunk))) incoming.pause();
        return;
      }
      // D48 keeps the identity checkpoint independent of the client's ability to receive the tail.
      const frame = chunk.subarray(0, frameEnd);
      const tail = chunk.subarray(frameEnd);
      const frameAccepted = res.write(frame, tracker.write(frame));
      const tailAccepted = tail.length === 0 || res.write(tail, tracker.write(tail));
      if (!frameAccepted || !tailAccepted) incoming.pause();
    });
  }

  req.on('error', clientAborted);
  res.on('error', clientAborted);
  res.once('close', () => {
    if (!res.writableFinished) clientAborted();
  });

  if (observation.path === null) {
    // Only origin-form targets can be appended to the configured path.
    req.resume();
    rejectBody(400, 'invalid-path', 'Bad Request');
    return;
  }

  req.on('data', (chunk) => {
    if (responseObserved) return;
    observation.bodyBytes += chunk.length;
    if (observation.bodyBytes > MAX_BODY_BYTES) {
      rejectBody(413, 'body-too-large', 'Payload Too Large');
      return;
    }
    chunks.push(chunk);
  });
  req.once('end', () => {
    if (responseObserved) return;
    const body = Buffer.concat(chunks, observation.bodyBytes);
    chunks.length = 0;
    decodeObservation(observation, body, req.headers['content-encoding']);
    if (observation.decoded.reason === 'body-too-large') {
      rejectBody(413, 'body-too-large', 'Payload Too Large');
      return;
    }
    observeRequest();
    if (req.socket.destroyed) {
      clientAborted();
      return;
    }

    const headers = forwardHeaders(req.headers, true);
    headers['content-length'] = body.length;
    const transport = base.protocol === 'https:' ? https : http;
    try {
      // Node derives Host and DNS SNI from the configured upstream hostname.
      upstream = transport.request({
        hostname: base.hostname.replace(/^\[|\]$/g, ''),
        port: base.port,
        path: req.url === '*' ? '*' : base.pathname.replace(/\/+$/, '') + req.url,
        method: req.method,
        headers,
        agent: false,
        rejectUnauthorized: true,
      }, streamResponse);
      upstream.on('error', upstreamFailed);
      upstream.once('upgrade', (_response, socket) => {
        socket.destroy();
        upstreamFailed();
      });
      upstream.end(body);
    } catch {
      upstream?.destroy();
      upstreamFailed();
    }
  });
}

export async function startLoopbackObserver({ upstreamBase, onObservation } = {}) {
  const base = upstreamUrl(upstreamBase);
  if (typeof onObservation !== 'function') throw new TypeError('invalid-observation-callback');
  function emit(observation) {
    // A caller can throw with tool output in the error. Keep it off the wire and out of logs.
    try {
      Promise.resolve(onObservation(observation)).catch(() => {});
    } catch {}
  }

  let seq = 0;
  const sockets = new Set();
  const open = new Map();
  const server = http.createServer((req, res) => forwardRequest(req, res, base, ++seq, emit, open));
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('upgrade', (req, socket) => {
    const observation = requestObservation(req, ++seq);
    observation.decoded.reason = 'websocket-refused';
    emit(observation);
    emit({
      seq: observation.seq, phase: 'response', upstreamStatus: null, reason: 'websocket-refused',
      completed: false, inspection: NO_RESPONSE_INSPECTION,
    });
    socket.on('error', () => {});
    socket.end('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });

  await new Promise((resolve, reject) => {
    server.on('error', () => reject(new Error('loopback-listen-error')));
    server.listen(0, '127.0.0.1', resolve);
  });

  let closing;
  return {
    port: server.address().port,
    close() {
      closing ??= new Promise((resolve) => {
        server.close(resolve);
        // D48 freezes every response prefix at shutdown before the probe can read the settled observations.
        for (const abort of open.values()) abort();
        for (const socket of sockets) socket.destroy();
      }).then(() => Promise.all(open.keys())).then(() => {});
      return closing;
    },
  };
}

export function persistableObservation(observation) {
  const summary = {};
  for (const key of [
    'seq', 'phase', 'method', 'path', 'bodyBytes', 'contentEncoding',
    'previousResponseId', 'upstreamStatus', 'reason', 'auxiliary', 'completed', 'itemTypes',
  ]) {
    if (Object.hasOwn(observation, key)) summary[key] = observation[key];
  }
  if (observation.decoded) {
    const { ok, reason } = observation.decoded;
    summary.decoded = { ok, reason };
  }
  if (observation.items) summary.items = observation.items.map(observationSummary);
  if (observation.inspection && typeof observation.inspection === 'object') {
    summary.inspection = persistableInspection(observation.inspection);
  }
  if (observation.calls) {
    // Names and argument keys are model-authored text; D45 persists only allowlisted values.
    summary.calls = observation.calls.map(({ name, args }) => {
      const keys = Object.keys(args ?? {});
      return {
        name: KNOWN_TOOL_NAMES.has(name) ? name : 'other',
        argsKeys: keys.filter((key) => KNOWN_ARG_KEYS.has(key)).sort(),
        otherArgsKeys: keys.filter((key) => !KNOWN_ARG_KEYS.has(key)).length,
      };
    });
  }
  return summary;
}
