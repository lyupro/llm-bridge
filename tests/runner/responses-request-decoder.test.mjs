/** Guards exact Responses output comparison and the outbound observation persistence boundary in Plan_85 D45. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { persistableObservation } from '../../src/home/lib/runner/loopback-observer.mjs';
import {
  compareToolOutput,
  decodeRequestBody,
  observationSummary,
  toolOutputsFromRequest,
} from '../../src/home/lib/runner/responses-request-decoder.mjs';

const SECRET = 'fixture-output-secret-9f4d';
const REQUEST = { input: [{ type: 'message', role: 'user', content: 'Inspect the résumé 🌲' }] };
const REQUEST_BYTES = Buffer.from(JSON.stringify(REQUEST), 'utf8');

function toolOutput(callId, output) {
  return { type: 'function_call_output', call_id: callId, output };
}

function toolCall(callId, args) {
  return { type: 'function_call', call_id: callId, name: 'exec_command', arguments: args };
}

function assertFailure(result, reason) {
  assert.deepEqual(result, { ok: false, reason });
  assert.equal(JSON.stringify(result).includes(SECRET), false);
}

function witness(text) {
  return {
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
  };
}

function extractItem(output) {
  const body = Buffer.from(JSON.stringify({ input: [toolOutput('call-1', output)] }), 'utf8');
  const decoded = decodeRequestBody(body);
  assert.equal(decoded.ok, true);
  const extracted = toolOutputsFromRequest(decoded.json);
  assert.equal(extracted.ok, true);
  return extracted.items[0];
}

for (const [encoding, compress] of [
  ['gzip', gzipSync],
  ['deflate', deflateSync],
  ['br', brotliCompressSync],
  ['zstd', zstdCompressSync],
]) {
  test(`decodes ${encoding} to the same JSON as identity`, () => {
    assert.deepEqual(decodeRequestBody(compress(REQUEST_BYTES), encoding), { ok: true, json: REQUEST });
  });
}

test('accepts absent, empty, and explicit identity headers and normalizes coding names', () => {
  for (const encoding of [undefined, '', 'identity']) {
    assert.deepEqual(decodeRequestBody(REQUEST_BYTES, encoding), { ok: true, json: REQUEST });
  }
  assert.deepEqual(decodeRequestBody(gzipSync(REQUEST_BYTES), ' GZip\t'), { ok: true, json: REQUEST });
});

test('decoding failures return only fixed reason codes', () => {
  const secretBytes = Buffer.from(SECRET, 'utf8');
  const invalidUtf8 = Buffer.concat([Buffer.from(`"${SECRET}`, 'utf8'), Buffer.from([0xc3, 0x22])]);
  // With replacement decoding this body would still parse as a JSON string.
  for (const [bytes, encoding, reason] of [
    [secretBytes, SECRET, 'encoding-unsupported'],
    [secretBytes, 'gzip, br', 'encoding-unsupported'],
    [secretBytes, 'gzip', 'decode-failed'],
    [invalidUtf8, 'identity', 'utf8-invalid'],
    [secretBytes, 'identity', 'json-invalid'],
  ]) {
    assertFailure(decodeRequestBody(bytes, encoding), reason);
  }
});

test('accepts a body at the 64 MiB cap and rejects larger encoded or expanded bodies', () => {
  const cap = 64 * 1024 * 1024;
  const body = Buffer.alloc(cap + 1, 0x20);
  const json = JSON.stringify({ fixture: SECRET });
  body.write(json, 'utf8');
  assert.deepEqual(decodeRequestBody(body.subarray(0, cap)), { ok: true, json: { fixture: SECRET } });
  assertFailure(decodeRequestBody(body), 'body-too-large');
  assertFailure(decodeRequestBody(body, 'gzip'), 'body-too-large');
  assertFailure(decodeRequestBody(gzipSync(body), 'gzip'), 'body-too-large');
  assertFailure(decodeRequestBody(zstdCompressSync(body), 'zstd'), 'body-too-large');
});

test('extracts tool outputs in order and leaves unsupported items without bytes', () => {
  const result = toolOutputsFromRequest({
    input: [
      null,
      { type: 'message', content: [toolOutput('nested', SECRET)] },
      toolOutput('string', 'résumé'),
      toolOutput('parts', [
        { type: 'input_text', text: 'first\r\n' },
        { type: 'output_text', text: 'second 🌲 ' },
      ]),
      toolOutput('image', [{ type: 'output_text', text: SECRET }, { type: 'input_image', text: SECRET }]),
      toolOutput('bad-text', [{ type: 'output_text', text: 42 }]),
      toolOutput('null-part', [null]),
      toolOutput('object', { text: SECRET }),
      toolOutput('missing'),
      toolOutput('empty-parts', []),
    ],
  });
  assert.deepEqual(result, {
    ok: true,
    previousResponseId: false,
    calls: [],
    itemTypes: { unknown: 1, message: 1, function_call_output: 8 },
    items: [
      { callId: 'string', shape: 'string', bytes: Buffer.from('résumé', 'utf8') },
      { callId: 'parts', shape: 'parts', bytes: Buffer.from('first\r\nsecond 🌲 ', 'utf8') },
      { callId: 'image', shape: 'unsupported', bytes: undefined },
      { callId: 'bad-text', shape: 'unsupported', bytes: undefined },
      { callId: 'null-part', shape: 'unsupported', bytes: undefined },
      { callId: 'object', shape: 'unsupported', bytes: undefined },
      { callId: 'missing', shape: 'unsupported', bytes: undefined },
      { callId: 'empty-parts', shape: 'parts', bytes: Buffer.alloc(0) },
    ],
  });
});

test('requires a top-level input array and unique non-empty string call IDs', () => {
  for (const json of [null, {}, { input: {} }, { request: { input: [] } }]) {
    assertFailure(toolOutputsFromRequest(json), 'input-missing');
  }
  for (const callId of [undefined, '', 4]) {
    assertFailure(toolOutputsFromRequest({ input: [toolOutput('valid', SECRET), toolOutput(callId, SECRET)] }),
      'call-id-invalid');
  }
  assertFailure(toolOutputsFromRequest({ input: [toolOutput(SECRET, SECRET), toolOutput(SECRET, null)] }),
    'call-id-duplicate');
});

test('extracts direct function calls in order and lets a call share its ID with its output', () => {
  const args = { workdir: 'C:\\work', cmd: SECRET, options: { enabled: true } };
  const result = toolOutputsFromRequest({
    input: [toolCall('first', JSON.stringify(args)), toolOutput('first', SECRET), toolCall('second', '{}')],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.calls, [
    { callId: 'first', name: 'exec_command', args },
    { callId: 'second', name: 'exec_command', args: {} },
  ]);
  assert.deepEqual(result.items.map(({ callId }) => callId), ['first']);
});

test('flags absent or invalid function arguments without leaking the original value', () => {
  for (const value of [undefined, {}, [SECRET], '', `{${SECRET}`, 'null', '[]', '1', 'true', JSON.stringify(SECRET)]) {
    const result = toolOutputsFromRequest({ input: [toolCall('call-1', value)] });
    assert.equal(result.ok, true);
    assert.deepEqual(result.calls, [{ callId: 'call-1', name: 'exec_command', args: null, argsReason: 'arguments-invalid' }]);
    assert.equal(JSON.stringify(result).includes(SECRET), false);
  }
});

test('rejects invalid and duplicate direct function call IDs', () => {
  for (const callId of [undefined, '', 4]) {
    assertFailure(toolOutputsFromRequest({ input: [toolCall('valid', '{}'), toolCall(callId, '{}')] }),
      'call-id-invalid');
  }
  assertFailure(toolOutputsFromRequest({ input: [toolCall(SECRET, '{}'), toolCall(SECRET, '{}')] }), 'call-id-duplicate');
});

test('counts allowlisted input types and keeps custom tool output and unknown types out of persisted evidence', () => {
  const types = [
    'message', 'agent_message', 'reasoning', 'custom_tool_call', 'local_shell_call', 'local_shell_call_output',
    'tool_search_call', 'tool_search_output', 'web_search_call', 'image_generation_call', 'additional_tools',
    'compaction', 'context_compaction', 'configuration_update',
  ];
  const result = toolOutputsFromRequest({ input: [
    ...types.map((type) => ({ type })), { type: 'message' }, toolCall('direct', '{}'), toolOutput('direct', ''),
    { type: 'custom_tool_call_output', output: SECRET }, { type: SECRET }, { type: '__proto__' }, {}, null,
  ] });
  assert.equal(result.ok, true);
  const expected = {
    ...Object.fromEntries(types.map((type) => [type, 1])), message: 2,
    function_call: 1, function_call_output: 1, custom_tool_call_output: 1, unknown: 4,
  };
  assert.deepEqual(result.itemTypes, expected);
  assert.deepEqual(result.items, [{ callId: 'direct', shape: 'string', bytes: Buffer.alloc(0) }]);
  const summary = persistableObservation(result);
  assert.deepEqual(summary.itemTypes, expected);
  const serialized = JSON.stringify(summary);
  for (const privateType of [SECRET, '__proto__']) assert.equal(serialized.includes(privateType), false);
});

test('reports whether previous_response_id is present and non-null', () => {
  for (const [json, previousResponseId] of [
    [{ input: [], previous_response_id: SECRET }, true],
    [{ input: [], previous_response_id: '' }, true],
    [{ input: [], previous_response_id: null }, false],
    [{ input: [] }, false],
  ]) {
    const result = toolOutputsFromRequest(json);
    assert.deepEqual(result, { ok: true, previousResponseId, items: [], calls: [], itemTypes: {} });
    assert.equal(JSON.stringify(result).includes(SECRET), false);
  }
});

test('compares the exact UTF-8 bytes of strings and joined parts', () => {
  for (const text of ['', 'é 🌲', 'say "hi"', 'C:\\work', 'line one\r\nline two', 'tail \t ']) {
    assert.deepEqual(compareToolOutput(extractItem(text), witness(text)), { match: true, reason: 'match' });
  }
  const parts = [{ type: 'input_text', text: 'é\r\n' }, { type: 'output_text', text: ' "C:\\path"  ' }];
  assert.deepEqual(compareToolOutput(extractItem(parts), witness('é\r\n "C:\\path"  ')),
    { match: true, reason: 'match' });
});

test('rejects middle edits, extra bytes, unsupported shapes, and different digests', () => {
  const original = 'header MIDDLE footer';
  const expected = witness(original);
  for (const [output, reason] of [
    [original.replace('MIDDLE', 'MIDdLE'), 'digest-mismatch'],
    [original.replace('MIDDLE', ''), 'length-mismatch'],
    [`${original}\n`, 'length-mismatch'],
    [`prefix ${original} suffix`, 'length-mismatch'],
  ]) {
    assert.deepEqual(compareToolOutput(extractItem(output), expected), { match: false, reason });
  }
  assert.deepEqual(compareToolOutput(extractItem(original), { ...expected, sha256: '0'.repeat(64) }),
    { match: false, reason: 'digest-mismatch' });
  assert.deepEqual(compareToolOutput(extractItem(original), { ...expected, sha256: expected.sha256.toUpperCase() }),
    { match: false, reason: 'digest-mismatch' });
  assert.deepEqual(compareToolOutput(extractItem({ text: original }), witness('')),
    { match: false, reason: 'shape-unsupported' });
});

test('summarizes only shape, length, and digest even when output bytes are unavailable', () => {
  const callId = 'private-call-id';
  for (const [output, shape, text] of [
    [SECRET, 'string', SECRET],
    [[{ type: 'output_text', text: SECRET }], 'parts', SECRET],
    [{ text: SECRET }, 'unsupported', null],
  ]) {
    const { items: [item] } = toolOutputsFromRequest({ input: [toolOutput(callId, output)] });
    const summary = observationSummary(item);
    // An unsupported shape must never summarize like a genuine empty output.
    const expected = text === null ? { bytes: null, sha256: null } : witness(text);
    assert.deepEqual(summary, { shape, ...expected });
    if (text === null) assert.notDeepEqual(summary, { shape: 'string', ...witness('') });
    const serialized = JSON.stringify(summary);
    assert.equal(serialized.includes(callId), false);
    assert.equal(serialized.includes(SECRET), false);
  }
});
