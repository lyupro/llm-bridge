/** OW-136 D1: the order is the first conversation message of the host transcript, read from a bounded prefix. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withTempTree } from './temp-tree.mjs';
import { READ_CAP_BYTES, READ_CHUNK_BYTES, readTranscriptOrder } from '../src/home/lib/dispatcher-order-reader.mjs';
import { transcriptPrompt } from '../src/home/lib/dispatcher-order.mjs';

const ORDER = 'task file: C:/abs/task.md';
const queued = (uuid = 'a0') => ({
  type: 'attachment', uuid, isMeta: true, version: '2.1.347',
  attachment: { type: 'queued_command', isMeta: true, prompt: ORDER },
});
const order = (parentUuid = 'a0') => ({ type: 'user', parentUuid, message: { role: 'user', content: ORDER } });
const reminder = { type: 'user', isMeta: true, message: { role: 'user', content: '<system-reminder>x</system-reminder>' } };
const assistant = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } };

function transcript(directory, records, { eol = '\n', trailing = true } = {}) {
  const file = path.join(directory, `t-${fs.readdirSync(directory).length}.jsonl`);
  const lines = records.map((record) => (typeof record === 'string' ? record : JSON.stringify(record)));
  fs.writeFileSync(file, lines.join(eol) + (trailing ? eol : ''));
  return file;
}

function read(records, options) {
  return withTempTree('order-reader-', (directory) => readTranscriptOrder(transcript(directory, records, options)));
}

test('the order is accepted first (2.1.346 shape) and after leading service records (2.1.347 shape)', async () => {
  assert.equal((await read([order()])).text, ORDER);
  assert.deepEqual((await read([queued(), order(), reminder])).skippedTypes, ['attachment']);
  const two = await read([queued('a0'), queued('a1'), order('a1'), reminder]);
  assert.equal(two.text, ORDER);
  assert.deepEqual(two.skippedTypes, ['attachment', 'attachment']);
  const three = await read([queued('a0'), queued('a1'), queued('a2'), order('a2'), reminder]);
  assert.equal(three.text, ORDER);
  assert.equal(three.hostVersion, '2.1.347');
});

test('unknown service types and a meta user before the order are skipped by their kind alone', async () => {
  const result = await read([
    { type: 'queue-operation', operation: 'enqueue' }, { type: 'brand-new-2027', x: 1 }, 'null', '[1]', reminder, order('x'),
  ]);
  assert.equal(result.text, ORDER);
  assert.deepEqual(result.skippedTypes, ['queue-operation', 'brand-new-2027', 'unknown', 'unknown', 'user:meta']);
});

test('an assistant message first, or a first user message without text, refuses; any first text is passed on', async () => {
  assert.equal((await read([assistant, order()])).text, null);
  assert.equal((await read([{ type: 'x', message: { role: 'assistant', content: 'y' } }, order()])).text, null);
  assert.equal((await read([queued(), { type: 'user', message: { content: 'please hello' } }, order()])).text, 'please hello');
  const toolResult = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'r' }] } };
  assert.equal((await read([queued(), toolResult, order()])).text, null);
  assert.equal((await read([{ type: 'user', message: { content: '' } }, order()])).text, null);
});

test('"task file:" inside an attachment never becomes the order', async () => {
  assert.equal((await read([queued()])).text, null);
  assert.equal((await read([queued(), queued('a1')])).text, null);
  const noText = await read([{ type: 'attachment', attachment: { type: 'queued_command', prompt: ORDER } }, assistant]);
  assert.equal(noText.text, null);
});

test('malformed JSON before the order, an empty file and a missing file fail closed', async () => {
  const result = await read(['{"type":"attachment"', order()]);
  assert.equal(result.text, null);
  assert.equal((await read([])).text, null);
  assert.equal(readTranscriptOrder(path.join('Z:', 'no', 'such', 'agent.jsonl')).text, null);
  await withTempTree('order-reader-', (directory) => {
    assert.equal(transcriptPrompt(directory), null, 'a directory is an unreadable file');
  });
});

test('CRLF files and an unterminated last line are tolerated only when the line is whole', async () => {
  assert.equal((await read([queued(), order()], { eol: '\r\n' })).text, ORDER);
  assert.equal((await read([queued(), order()], { trailing: false })).text, ORDER);
  const partial = JSON.stringify(order()).slice(0, 30);
  assert.equal((await read([queued(), partial], { trailing: false })).text, null);
});

test('a line over the 1 MiB cap refuses, as does an order that begins past the cap', async () => {
  const huge = { type: 'attachment', attachment: { prompt: 'x'.repeat(READ_CAP_BYTES) } };
  assert.equal((await read([huge, order()])).text, null);
  const filler = { type: 'attachment', pad: 'y'.repeat(60000) };
  const many = Array.from({ length: Math.ceil(READ_CAP_BYTES / 60000) + 2 }, () => filler);
  assert.equal((await read([...many, order()])).text, null);
});

test('multibyte text split across a chunk boundary is decoded whole', async () => {
  const text = `task file: C:/задача/${'ж'.repeat(40)}.md`;
  for (let pad = 0; pad < 4; pad += 1) {
    // Moves the 2-byte letters across the chunk edge in every alignment.
    const record = { type: 'user', pad: 'p'.repeat(READ_CHUNK_BYTES - 120 + pad), message: { content: text } };
    assert.equal((await read([record])).text, text, `alignment ${pad}`);
  }
});

test('bounded read: opens and bytes read are the same with 0 and with many records after the order', async () => {
  // The order line ends exactly on the second chunk edge, so the last read is full in both files.
  const first = `${JSON.stringify(queued())}\n`;
  const bare = JSON.stringify({ ...order(), pad: '' });
  const padded = { ...order(), pad: 'z'.repeat(2 * READ_CHUNK_BYTES - first.length - bare.length - 1) };
  const after = Array.from({ length: 3000 }, (_, index) => ({ type: 'assistant', message: { content: `n${index}` } }));
  const measure = (file) => {
    const counts = { opens: 0, reads: 0, bytes: 0 };
    const { openSync, readSync } = fs;
    fs.openSync = (...args) => { counts.opens += 1; return openSync(...args); };
    fs.readSync = (...args) => { const read = readSync(...args); counts.reads += 1; counts.bytes += read; return read; };
    try {
      assert.equal(readTranscriptOrder(file).text, ORDER);
    } finally {
      Object.assign(fs, { openSync, readSync });
    }
    return counts;
  };
  await withTempTree('order-reader-', (directory) => {
    const none = measure(transcript(directory, [queued(), padded]));
    const lots = measure(transcript(directory, [queued(), padded, ...after]));
    assert.equal(fs.statSync(path.join(directory, 't-0.jsonl')).size, 2 * READ_CHUNK_BYTES);
    assert.deepEqual(none, { opens: 1, reads: 2, bytes: 2 * READ_CHUNK_BYTES });
    assert.deepEqual(lots, none);
  });
});
