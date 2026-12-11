/** Forwards one Codex attempt over HTTP while observing outbound Responses requests in memory. */
import http from 'node:http';
import https from 'node:https';
import {
  MAX_BODY_BYTES, decodeRequestBody, observationSummary, toolOutputsFromRequest,
} from './responses-request-decoder.mjs';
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

function isCompletionFrame(frame) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(frame);
    let data = '';
    let separator = '';
    for (let start = 0, end; (end = text.indexOf('\n', start)) !== -1; start = end + 1) {
      const line = text.slice(start, text[end - 1] === '\r' ? end - 1 : end);
      if (line !== 'data' && !line.startsWith('data:')) continue;
      data += separator + line.slice(line[5] === ' ' ? 6 : 5);
      separator = '\n';
    }
    return JSON.parse(data)?.type === 'response.completed';
  } catch {
    return false;
  }
}

function completionFrameReader() {
  const parts = [];
  let retainedBytes = 0;
  let lineBytes = 0;
  let endsWithCR = false;
  return (chunk) => {
    let frameStart = 0;
    for (let offset = 0; offset < chunk.length;) {
      const newline = chunk.indexOf(0x0a, offset);
      const end = newline === -1 ? chunk.length : newline;
      if (end > offset) endsWithCR = chunk[end - 1] === 0x0d;
      lineBytes = Math.min(lineBytes + end - offset, 2);
      if (newline === -1) break;
      offset = newline + 1;
      const blank = lineBytes === 0 || (lineBytes === 1 && endsWithCR);
      lineBytes = 0;
      endsWithCR = false;
      if (!blank) continue;

      const frameBytes = retainedBytes + offset - frameStart;
      if (frameBytes <= MAX_BODY_BYTES) {
        const tail = chunk.subarray(frameStart, offset);
        const frame = parts.length ? Buffer.concat([...parts, tail], frameBytes) : tail;
        if (isCompletionFrame(frame)) return offset;
      }
      parts.length = 0;
      retainedBytes = 0;
      frameStart = offset;
    }

    // Drop oversized frames until their delimiter. Keep forwarding the original bytes.
    retainedBytes = Math.min(retainedBytes + chunk.length - frameStart, MAX_BODY_BYTES + 1);
    if (retainedBytes > MAX_BODY_BYTES) parts.length = 0;
    else if (frameStart < chunk.length) parts.push(Buffer.from(chunk.subarray(frameStart)));
    return 0;
  };
}

function forwardRequest(req, res, base, seq, emit) {
  const observation = requestObservation(req, seq);
  const chunks = [];
  let upstream;
  let upstreamStatus = null;
  let requestObserved = false;
  let responseObserved = false;
  let completed = false;
  let readCompletionFrame;

  function observeRequest() {
    requestObserved = true;
    emit(observation);
  }

  function finish(reason) {
    if (responseObserved) return;
    responseObserved = true;
    readCompletionFrame = undefined;
    if (!requestObserved) {
      observation.decoded.reason = reason;
      observeRequest();
    }
    emit({ seq, phase: 'response', upstreamStatus, reason, completed });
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
    const contentType = incoming.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'text/event-stream') {
      incoming.once('end', () => finish(null));
      incoming.pipe(res);
      return;
    }

    readCompletionFrame = completionFrameReader();
    res.once('finish', () => finish(null));
    res.on('drain', () => incoming.resume());
    incoming.once('end', () => res.end());
    incoming.on('data', (chunk) => {
      if (responseObserved) return;
      const frameEnd = readCompletionFrame?.(chunk);
      if (!frameEnd) {
        if (!res.write(chunk)) incoming.pause();
        return;
      }
      readCompletionFrame = undefined;
      // D46 ties the flush to the frame boundary because the client can close before reading any trailing bytes.
      const frameAccepted = res.write(chunk.subarray(0, frameEnd), (error) => {
        if (!error) completed = true;
      });
      const tailAccepted = frameEnd === chunk.length || res.write(chunk.subarray(frameEnd));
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
  const server = http.createServer((req, res) => forwardRequest(req, res, base, ++seq, emit));
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('upgrade', (req, socket) => {
    const observation = requestObservation(req, ++seq);
    observation.decoded.reason = 'websocket-refused';
    emit(observation);
    emit({ seq: observation.seq, phase: 'response', upstreamStatus: null, reason: 'websocket-refused', completed: false });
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
        // Include unfinished requests and refused upgrades in the attempt's shutdown.
        for (const socket of sockets) socket.destroy();
      });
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
