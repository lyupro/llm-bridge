/** Exercises D48 framing, coding, bounds, and the frozen downstream write watermark. */
import assert from 'node:assert/strict';
import { Transform } from 'node:stream';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { createSseCompletionTracker } from '../../src/home/lib/runner/loopback-sse-completion.mjs';
import { MAX_BODY_BYTES } from '../../src/home/lib/runner/responses-request-decoder.mjs';

const TERMINAL = Buffer.from('event: note\r\ndata: {"type":"response.completed",\r\ndata: "label":"résumé"}\r\n\r\n', 'utf8');
const TAIL = Buffer.from('data: {"type":"response.output_text.delta"}\n\n', 'utf8');
const SECRET = 'SYNTHETIC-PRIVATE-RESPONSE';
const CODINGS = [
  ['identity', (bytes) => bytes], ['gzip', zlib.gzipSync], ['deflate', zlib.deflateSync],
  ['br', zlib.brotliCompressSync], ['zstd', zlib.zstdCompressSync],
];

function tracker(contentEncoding, surface = zlib) {
  return createSseCompletionTracker({
    contentEncoding, contentTypeClass: 'text/event-stream', inspectAsSse: true, successful: true, zlib: surface,
  });
}

function writes(value, chunk) {
  const end = value.split(chunk);
  const chunks = end && end < chunk.length ? [chunk.subarray(0, end), chunk.subarray(end)] : [chunk];
  return chunks.map((part) => value.write(part));
}

for (const [coding, compress] of CODINGS) {
  test(`D48 recognizes the same multiline UTF-8 SSE event from split ${coding} writes`, async () => {
    const body = compress(TERMINAL);
    const value = tracker(coding);
    // A one-byte write splits both UTF-8 code points and the final CRLF in the identity case.
    for (let offset = 0; offset < body.length; offset++) {
      for (const ack of writes(value, body.subarray(offset, offset + 1))) ack();
    }
    assert.deepEqual(await value.close({ ended: true }), {
      coding, media: 'sse', contentTypeClass: 'text/event-stream',
      wireBytes: body.length, ackedBytes: body.length, frames: 1,
      oversizedFrames: 0, rejectedFrames: 0, recognized: true, writeStateAtClose: 'flushed', inspection: 'ok',
    });
  });
}

test('D48 splits identity exactly at the terminal delimiter even when the tail remains pending', async () => {
  const value = tracker(undefined);
  const body = Buffer.concat([TERMINAL, TAIL]);
  const end = value.split(body);
  assert.equal(end, TERMINAL.length);
  const boundary = value.write(body.subarray(0, end));
  const tail = value.write(body.subarray(end));
  boundary();
  const settled = value.close({ ended: false });
  tail();
  assert.equal(value.close({ ended: false }), settled);
  assert.deepEqual(await settled, {
    coding: 'identity', media: 'sse', contentTypeClass: 'text/event-stream',
    wireBytes: body.length, ackedBytes: end, frames: 1,
    oversizedFrames: 0, rejectedFrames: 0, recognized: true, writeStateAtClose: 'pending', inspection: 'ok',
  });
});

for (const coding of ['identity', 'gzip']) {
  for (const state of ['pending', 'failed', 'flushed']) {
    test(`D48 freezes a ${state} ${coding} covering write with one verdict`, async () => {
      const value = tracker(coding);
      const body = coding === 'gzip' ? zlib.gzipSync(Buffer.concat([TERMINAL, TAIL])) : TERMINAL;
      const [ack] = writes(value, body);
      if (state === 'failed') ack(new Error(SECRET));
      if (state === 'flushed') ack();
      const settled = value.close({ ended: false });
      if (state === 'pending') ack();
      assert.equal(value.close({ ended: true }), settled);
      const verdict = await settled;
      assert.partialDeepStrictEqual(verdict, {
        wireBytes: body.length, ackedBytes: state === 'flushed' ? body.length : 0,
        recognized: state === 'flushed', frames: state === 'flushed' ? 1 : 0,
        writeStateAtClose: state, inspection: state === 'flushed' ? 'ok' : 'incomplete',
      });
      assert.equal(JSON.stringify(verdict).includes(SECRET), false);
    });
  }
}

test('D48 acknowledges out-of-order callbacks only after every earlier write succeeds', async () => {
  for (const gapCloses of [false, true]) {
    const value = tracker('gzip');
    const body = zlib.gzipSync(TERMINAL);
    const first = body.subarray(0, 9);
    const [ackFirst] = writes(value, first);
    const [ackRest] = writes(value, body.subarray(first.length));
    ackRest();
    if (gapCloses) ackFirst();
    else ackFirst(new Error(SECRET));
    assert.partialDeepStrictEqual(await value.close({ ended: false }), {
      ackedBytes: gapCloses ? body.length : 0, recognized: gapCloses,
      writeStateAtClose: gapCloses ? 'flushed' : 'failed', inspection: gapCloses ? 'ok' : 'incomplete',
    });
  }
});

function gatedDecoder() {
  const release = Promise.withResolvers();
  const decoder = new Transform({
    transform(chunk, _encoding, callback) {
      release.promise.then(() => callback(null, chunk));
    },
  });
  decoder.flush = (callback) => decoder.write(Buffer.alloc(0), callback);
  return { release, surface: { createGunzip: () => decoder } };
}

test('D48 credits late decoder output only when the frozen prefix covers the delimiter', async () => {
  for (const complete of [true, false]) {
    const { release, surface } = gatedDecoder();
    const value = tracker('gzip', surface);
    const prefix = complete ? TERMINAL : TERMINAL.subarray(0, -1);
    writes(value, prefix)[0]();
    const ackTail = complete ? null : writes(value, TERMINAL.subarray(-1))[0];
    const settled = value.close({ ended: false });
    ackTail?.();
    release.resolve();
    assert.equal(value.close({ ended: false }), settled);
    assert.partialDeepStrictEqual(await settled, {
      ackedBytes: prefix.length, recognized: complete, frames: complete ? 1 : 0,
      writeStateAtClose: complete ? 'flushed' : 'pending', inspection: complete ? 'ok' : 'incomplete',
    });
  }
});

test('D48 settles a stalled decoder within its time bound', { timeout: 3000 }, async () => {
  const { release, surface } = gatedDecoder();
  const value = tracker('gzip', surface);
  writes(value, TERMINAL)[0]();
  const settled = value.close({ ended: false });
  assert.partialDeepStrictEqual(await settled, {
    ackedBytes: TERMINAL.length, recognized: false, writeStateAtClose: 'flushed', inspection: 'bound-exceeded',
  });
  release.resolve();
  assert.equal(value.close({ ended: false }), settled);
});

test('D48 rejects a partial delimiter and ignores terminal-looking deltas and malformed data', async () => {
  for (const ended of [false, true]) {
    const value = tracker('identity');
    const prefix = TERMINAL.subarray(0, -1);
    writes(value, prefix)[0]();
    assert.partialDeepStrictEqual(await value.close({ ended }), {
      ackedBytes: prefix.length, frames: 0, recognized: false, inspection: 'incomplete',
    });
  }
  const value = tracker('identity');
  const invalid = Buffer.concat([
    Buffer.from(`data: {"type":"response.output_text.delta","text":"response.completed ${SECRET}"}\n\n`, 'utf8'),
    Buffer.from('data: {invalid}\n\n', 'utf8'),
    Buffer.from([0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0xc3, 0x0a, 0x0a]),
    TERMINAL.subarray(0, -2),
  ]);
  writes(value, invalid)[0]();
  const verdict = await value.close({ ended: true });
  assert.partialDeepStrictEqual(verdict, { frames: 3, rejectedFrames: 2, recognized: false, inspection: 'incomplete' });
  assert.equal(JSON.stringify(verdict).includes(SECRET), false);
});

test('D48 reports unknown, stacked, malformed, and unavailable codings using fixed enums', async () => {
  for (const coding of [SECRET, 'gzip, br', 'gzip; invalid', '', 'zstd']) {
    const value = tracker(coding, { createGunzip: zlib.createGunzip });
    writes(value, TERMINAL)[0]();
    const verdict = await value.close({ ended: true });
    assert.partialDeepStrictEqual(verdict, { coding: 'unsupported', frames: 0, recognized: false, inspection: 'unsupported' });
    assert.equal(JSON.stringify(verdict).includes(SECRET), false);
  }
  for (const surface of [zlib, { createGunzip() { throw new Error(SECRET); } }]) {
    const value = tracker('gzip', surface);
    writes(value, Buffer.from(SECRET, 'utf8'))[0]();
    const verdict = await value.close({ ended: true });
    assert.partialDeepStrictEqual(verdict, { coding: 'gzip', frames: 0, recognized: false, inspection: 'decode-error' });
    assert.equal(JSON.stringify(verdict).includes(SECRET), false);
  }
});

test('D48 bounds queued wire bytes and compressed expansion independently of the relay', { timeout: 5000 }, async () => {
  const oversized = Buffer.alloc(MAX_BODY_BYTES + 1, 0x20);
  const pending = tracker('gzip');
  pending.write(oversized);
  assert.partialDeepStrictEqual(await pending.close({ ended: false }), {
    wireBytes: oversized.length, ackedBytes: 0, oversizedFrames: 0, recognized: false, inspection: 'bound-exceeded',
  });

  const decoder = zlib.createGunzip();
  const stopped = Promise.withResolvers();
  decoder.once('close', stopped.resolve);
  const value = tracker('gzip', { createGunzip: () => decoder });
  const body = zlib.gzipSync(oversized);
  value.write(body)();
  // D48's output limit must stop decoding independently of the settlement timer.
  await stopped.promise;
  assert.partialDeepStrictEqual(await value.close({ ended: true }), {
    wireBytes: body.length, ackedBytes: body.length, oversizedFrames: 1, recognized: false, inspection: 'bound-exceeded',
  });
});
