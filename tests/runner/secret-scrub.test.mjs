import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSecretScrubber } from '../../src/home/lib/runner/secret-scrub.mjs';

const key = 'fixture-git-read-key-for-this-run';
const marker = '<git-read-key-redacted>'.padEnd(key.length, '-');

test('a line is scrubbed at every occurrence without changing its byte length', () => {
  const scrubber = createSecretScrubber([key, 'ééé']);
  const single = Buffer.from(`😀 ${key}\n`);
  assert.deepEqual(scrubber.line(single), Buffer.from(`😀 ${marker}\n`));
  const repeated = Buffer.from(`${key} ééé ${key}${key}\n`);
  const output = scrubber.line(repeated);
  assert.deepEqual(output, Buffer.from(`${marker} <git-r ${marker}${marker}\n`));
  assert.equal(output.length, repeated.length);
  assert.equal(repeated.toString('utf8'), `${key} ééé ${key}${key}\n`);
});

for (const chunks of [
  [key.slice(0, 9), key.slice(9)],
  [key.slice(0, 9), key.slice(9, 18), key.slice(18)],
]) {
  test(`a key split across ${chunks.length} chunks is scrubbed including its held-back bytes`, () => {
    const scrubber = createSecretScrubber([key]);
    const input = [`before ${chunks[0]}`, ...chunks.slice(1, -1), `${chunks.at(-1)} after`];
    const output = input.map((part) => scrubber.chunk(Buffer.from(part)));
    const tail = scrubber.flush();
    assert.equal(tail.length, key.length - 1);
    assert.deepEqual(Buffer.concat([...output, tail]), Buffer.from(`before ${marker} after`));
    assert.equal(scrubber.flush().length, 0);
  });
}

test('overlapping matches scrub the same bytes across chunks as in a line', () => {
  const scrubber = createSecretScrubber(['abcde', 'defgh', 'ghij']);
  const input = Buffer.from('abcdefghij');
  const line = scrubber.line(input);
  assert.equal(line.toString('utf8'), '<gi<gi<git');
  const chunks = [input.subarray(0, 6), input.subarray(6, 8), input.subarray(8)];
  assert.deepEqual(Buffer.concat([...chunks.map((chunk) => scrubber.chunk(chunk)), scrubber.flush()]), line);
});

test('flush preserves an incomplete key prefix at the end of the stream', () => {
  const scrubber = createSecretScrubber([key]);
  const prefix = Buffer.from(key.slice(0, -1));
  const before = Buffer.from('before ');
  assert.deepEqual(scrubber.chunk(Buffer.concat([before, prefix])), before);
  assert.deepEqual(scrubber.flush(), prefix);
});

test('without secrets, line and chunk return the original buffer and flush has no bytes', () => {
  const scrubber = createSecretScrubber([]);
  const input = Buffer.from('unchanged');
  assert.strictEqual(scrubber.line(input), input);
  assert.strictEqual(scrubber.chunk(input), input);
  assert.equal(scrubber.flush().length, 0);
});
