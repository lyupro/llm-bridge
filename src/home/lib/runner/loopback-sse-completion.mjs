/** Proves SSE completion from a bounded inspection copy of the downstream-acknowledged wire prefix (Plan_85 D48). */
import * as nodeZlib from 'node:zlib';
import { MAX_BODY_BYTES } from './responses-request-decoder.mjs';

const DECODERS = new Map([
  ['gzip', 'createGunzip'], ['deflate', 'createInflate'], ['br', 'createBrotliDecompress'],
  ['zstd', 'createZstdDecompress'],
]);
const SETTLEMENT_MS = 500;
const ENUMS = {
  coding: ['identity', ...DECODERS.keys(), 'unsupported'],
  media: ['sse', 'other'],
  contentTypeClass: ['text/event-stream', 'application/json', 'application/octet-stream',
    'text/plain', 'text/html', 'missing', 'other'],
  writeStateAtClose: ['none', 'pending', 'flushed', 'failed'],
  inspection: ['ok', 'unsupported', 'decode-error', 'bound-exceeded', 'not-sse', 'incomplete'],
};
const COUNTERS = ['wireBytes', 'ackedBytes', 'frames', 'oversizedFrames', 'rejectedFrames'];
export const NO_RESPONSE_INSPECTION = Object.freeze({
  coding: 'identity', media: 'other', wireBytes: 0, ackedBytes: 0, frames: 0,
  oversizedFrames: 0, rejectedFrames: 0, recognized: false, writeStateAtClose: 'none', inspection: 'not-sse',
});

export function classifyContentType(value) {
  if (value === undefined) return 'missing';
  const base = typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : '';
  // D49 reserves "missing" for absent headers; persist only the allowlisted base types.
  return base !== 'missing' && ENUMS.contentTypeClass.includes(base) ? base : 'other';
}

export function persistableInspection(value) {
  const summary = {};
  // D48 permits only fixed diagnostic values across the persistence boundary.
  for (const [key, values] of Object.entries(ENUMS)) {
    if (Object.hasOwn(value, key) && values.includes(value[key])) summary[key] = value[key];
  }
  for (const key of COUNTERS) {
    if (Object.hasOwn(value, key) && Number.isSafeInteger(value[key]) && value[key] >= 0) summary[key] = value[key];
  }
  if (Object.hasOwn(value, 'recognized') && typeof value.recognized === 'boolean') summary.recognized = value.recognized;
  return summary;
}

function isCompletionFrame(frame, stats) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(frame);
    const data = [];
    for (let start = 0, end; (end = text.indexOf('\n', start)) !== -1; start = end + 1) {
      const line = text.slice(start, text[end - 1] === '\r' ? end - 1 : end);
      if (line === 'data' || line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
    }
    return data.length !== 0 && JSON.parse(data.join('\n'))?.type === 'response.completed';
  } catch {
    stats.rejectedFrames++;
    return false;
  }
}

function completionFrameReader(stats) {
  let retained;
  let retainedBytes = 0;
  let lineBytes = 0;
  let endsWithCR = false;

  function retain(bytes) {
    const needed = retainedBytes + bytes.length;
    if (!retained || needed > retained.length) {
      // D48 bounds frame storage even when the upstream splits a frame into tiny writes.
      const capacity = Math.min(MAX_BODY_BYTES, Math.max(needed, (retained?.length ?? 512) * 2));
      const grown = Buffer.allocUnsafe(capacity);
      if (retainedBytes) retained.copy(grown, 0, 0, retainedBytes);
      retained = grown;
    }
    bytes.copy(retained, retainedBytes);
    retainedBytes = needed;
  }

  return (chunk, truncated) => {
    let frameStart = 0;
    for (let offset = 0; offset < chunk.length;) {
      const newline = chunk.indexOf(0x0a, offset);
      const end = newline === -1 ? chunk.length : newline;
      if (end > offset) endsWithCR = chunk[end - 1] === 0x0d;
      lineBytes = Math.min(lineBytes + end - offset, 2);
      if (newline === -1) break;
      offset = newline + 1;
      if (retainedBytes + offset - frameStart > MAX_BODY_BYTES) {
        stats.oversizedFrames++;
        return 0;
      }
      const blank = lineBytes === 0 || (lineBytes === 1 && endsWithCR);
      lineBytes = 0;
      endsWithCR = false;
      if (!blank) continue;

      const tail = chunk.subarray(frameStart, offset);
      if (retainedBytes) retain(tail);
      stats.frames++;
      if (isCompletionFrame(retained?.subarray(0, retainedBytes) ?? tail, stats)) return offset;
      retained = undefined;
      retainedBytes = 0;
      frameStart = offset;
    }
    const frameBytes = retainedBytes + chunk.length - frameStart;
    if (frameBytes > MAX_BODY_BYTES || (truncated && frameBytes === MAX_BODY_BYTES)) stats.oversizedFrames++;
    else if (frameStart < chunk.length) retain(chunk.subarray(frameStart));
    return 0;
  };
}

export function createSseCompletionTracker({ contentEncoding, contentTypeClass, inspectAsSse, successful, zlib = nodeZlib }) {
  if (!ENUMS.contentTypeClass.includes(contentTypeClass) || typeof inspectAsSse !== 'boolean' || typeof successful !== 'boolean') {
    throw new TypeError('invalid-sse-inspection-class');
  }
  const coding = contentEncoding === undefined ? 'identity' :
    typeof contentEncoding === 'string' ? contentEncoding.trim().toLowerCase() : 'unsupported';
  const factory = DECODERS.has(coding) ? zlib[DECODERS.get(coding)] : undefined;
  const supported = coding === 'identity' || typeof factory === 'function';
  const stats = {
    ...NO_RESPONSE_INSPECTION, coding: supported ? coding : 'unsupported',
    media: inspectAsSse ? 'sse' : 'other', contentTypeClass,
  };
  let outcome = !inspectAsSse ? 'not-sse' : !supported ? 'unsupported' : !successful ? 'incomplete' : null;
  let read = outcome === null ? completionFrameReader(stats) : null;
  const boundaryStats = { frames: 0, oversizedFrames: 0, rejectedFrames: 0 };
  let boundaryReader = read && coding === 'identity' ? completionFrameReader(boundaryStats) : null;
  let terminalOffset = Infinity;
  const waiting = new Map();
  const flushed = new Map();
  let queuedBytes = 0;
  let decodedBytes = 0;
  let lastWrite = 0;
  let watermark = 0;
  let failedWrite = Infinity;
  let decoder;
  let closed = false;
  let timer;
  const settled = Promise.withResolvers();

  function publish() {
    clearTimeout(timer);
    stats.inspection = outcome;
    settled.resolve(Object.freeze(stats));
  }

  function stop(reason) {
    if (outcome !== null) return;
    outcome = reason;
    read = boundaryReader = null;
    waiting.clear();
    decoder?.destroy();
    if (closed) publish();
  }

  function inspect(chunk) {
    if (outcome !== null) return;
    if (!stats.recognized) {
      const remaining = MAX_BODY_BYTES - decodedBytes;
      stats.recognized = read(chunk.subarray(0, remaining), chunk.length > remaining) !== 0;
    }
    decodedBytes += chunk.length;
    if (stats.recognized && !decoder) stop('ok');
    else if (decodedBytes > MAX_BODY_BYTES || stats.oversizedFrames) stop('bound-exceeded');
  }

  if (read && factory) {
    try {
      decoder = factory.call(zlib);
      decoder.on('data', inspect);
      decoder.on('error', () => stop('decode-error'));
      decoder.on('end', () => stop(stats.recognized ? 'ok' : 'incomplete'));
    } catch {
      stop('decode-error');
    }
  }

  function split(chunk) {
    if (!boundaryReader) return 0;
    // D48 keeps this speculative identity scan solely for choosing the downstream write boundary.
    const frameEnd = boundaryReader(chunk.subarray(0, Math.max(0, MAX_BODY_BYTES - stats.wireBytes)));
    if (frameEnd) terminalOffset = stats.wireBytes + frameEnd;
    if (frameEnd || boundaryStats.oversizedFrames || stats.wireBytes + chunk.length >= MAX_BODY_BYTES) boundaryReader = null;
    return frameEnd;
  }

  function write(chunk) {
    const number = ++lastWrite;
    const start = stats.wireBytes;
    const end = stats.wireBytes += chunk.length;
    if (outcome === null && number < failedWrite && start < terminalOffset) {
      queuedBytes += chunk.length;
      if (queuedBytes > MAX_BODY_BYTES) stop('bound-exceeded');
      else waiting.set(number, chunk);
    }
    return (error) => {
      if (closed || number >= failedWrite || number <= watermark || flushed.has(number)) return;
      if (error) {
        failedWrite = number;
        // D48 cannot use any writes beyond a permanent gap, even if their callbacks already succeeded.
        for (const [id, bytes] of waiting) {
          if (id < number) continue;
          queuedBytes -= bytes.length;
          waiting.delete(id);
        }
        for (const id of flushed.keys()) if (id >= number) flushed.delete(id);
        return;
      }
      flushed.set(number, end);
      while (flushed.has(watermark + 1)) {
        watermark++;
        stats.ackedBytes = flushed.get(watermark);
        flushed.delete(watermark);
        const bytes = waiting.get(watermark);
        if (!bytes) continue;
        waiting.delete(watermark);
        if (decoder) {
          decoder.write(bytes, (failure) => {
            queuedBytes -= bytes.length;
            if (failure) stop('decode-error');
            else if (stats.recognized) stop('ok');
          });
        } else {
          queuedBytes -= bytes.length;
          inspect(bytes);
        }
      }
    };
  }

  function close({ ended }) {
    if (closed) return settled.promise;
    closed = true;
    stats.writeStateAtClose = lastWrite === 0 ? 'none' :
      watermark === lastWrite ? 'flushed' : failedWrite === watermark + 1 ? 'failed' : 'pending';
    waiting.clear();
    flushed.clear();
    if (outcome !== null) publish();
    else if (!decoder || stats.ackedBytes === 0) stop('incomplete');
    else {
      timer = setTimeout(() => stop('bound-exceeded'), SETTLEMENT_MS);
      if (ended && watermark === lastWrite) decoder.end();
      // D48 settles the frozen prefix without requiring a compression footer from an open upstream.
      else decoder.flush((error) => stop(error ? 'decode-error' : stats.recognized ? 'ok' : 'incomplete'));
    }
    return settled.promise;
  }

  return { split, write, close };
}
