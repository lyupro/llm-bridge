/** Verifies pure OW-116 snapshot mutations against the shipped reader. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readLiveCatalog } from '../src/home/lib/live-catalog.mjs';
import { enrollEntry, withdrawEntry } from '../src/home/lib/live-catalog-writer.mjs';
import { makeTempTree } from './temp-tree.mjs';

const GENERATION = 'cutover-1';
const FIRST = Object.freeze({ locator: 'zeta/first', registrationIdentity: 'a1234567-1234-4abc-8def-123456789abc' });
const SECOND = Object.freeze({ locator: 'demo/second', registrationIdentity: null });
const NEW_IDENTITY = 'b1234567-1234-4abc-9def-123456789abc';

function digest(json) {
  return createHash('sha256').update(json, 'utf8').digest('hex');
}

function inputSnapshot(...entries) {
  const checksum = digest(JSON.stringify(entries.map((entry) => [entry.locator, entry.registrationIdentity ?? null])));
  entries.forEach(Object.freeze);
  return Object.freeze({ schema: 1, generation: GENERATION, checksum, entries: Object.freeze(entries) });
}

function assertMutation(input, { snapshot, changed }, expectedEntries, expectedChanged) {
  assert.equal(changed, expectedChanged);
  assert.notStrictEqual(snapshot, input);
  assert.notStrictEqual(snapshot.entries, input.entries);
  assert.equal(snapshot.schema, input.schema);
  assert.equal(snapshot.generation, input.generation);
  assert.deepEqual(snapshot.entries, expectedEntries);

  const root = makeTempTree('live-catalog-writer-');
  fs.writeFileSync(path.join(root, '.live-catalog-activation.json'),
    JSON.stringify({ mode: 'catalog', generation: GENERATION }), 'utf8');
  fs.writeFileSync(path.join(root, '.live-catalog.json'), JSON.stringify(snapshot), 'utf8');
  const expected = expectedEntries.length === 0
    ? { coverage: 'idle', generation: GENERATION }
    : { coverage: 'candidates', generation: GENERATION, entries: expectedEntries };
  assert.deepEqual(readLiveCatalog(root), expected);
}

test('enrollment appends a new locator in order and hashes the fixed canonical payload', () => {
  const input = inputSnapshot(FIRST);
  const result = enrollEntry(input, SECOND);
  assertMutation(input, result, [FIRST, SECOND], true);
  const canonical = '[["zeta/first","a1234567-1234-4abc-8def-123456789abc"],["demo/second",null]]';
  assert.equal(result.snapshot.checksum, digest(canonical));
});

test('repeat enrollment returns a fresh snapshot with changed false', () => {
  const input = inputSnapshot(FIRST, SECOND);
  assertMutation(input, enrollEntry(input, FIRST), [FIRST, SECOND], false);
});

test('conflicting enrollment names both registration identities', () => {
  const input = inputSnapshot(FIRST);
  assert.throws(() => enrollEntry(input, { ...FIRST, registrationIdentity: NEW_IDENTITY }), (error) => {
    assert.ok(error.message.includes(FIRST.registrationIdentity));
    assert.ok(error.message.includes(NEW_IDENTITY));
    return true;
  });
});

test('enrollment reaches the ceiling and refuses overflow', () => {
  const entries = Array.from({ length: 1_023 }, (_, index) => ({ locator: `project/run-${index}` }));
  const input = inputSnapshot(...entries);
  const result = enrollEntry(input, FIRST);
  assertMutation(input, result, [...entries, FIRST], true);
  assertMutation(result.snapshot, enrollEntry(result.snapshot, FIRST), [...entries, FIRST], false);
  assert.throws(() => enrollEntry(result.snapshot, SECOND), /entry limit exceeded.*1024/i);
});

test('withdrawal removes a matching entry and keeps the remaining order', () => {
  const third = { locator: 'alpha/third', registrationIdentity: NEW_IDENTITY };
  const input = inputSnapshot(FIRST, SECOND, third);
  assertMutation(input, withdrawEntry(input, SECOND), [FIRST, third], true);
});

test('withdrawing the last entry produces a readable idle snapshot', () => {
  const input = inputSnapshot(FIRST);
  assertMutation(input, withdrawEntry(input, FIRST), [], true);
});

test('withdrawing an absent locator returns a fresh snapshot with changed false', () => {
  const input = inputSnapshot(FIRST);
  assertMutation(input, withdrawEntry(input, SECOND), [FIRST], false);
});

test('withdrawal with a stale identity preserves the newer entry', () => {
  const newer = { ...FIRST, registrationIdentity: NEW_IDENTITY };
  const input = inputSnapshot(newer, SECOND);
  assertMutation(input, withdrawEntry(input, FIRST), [newer, SECOND], false);
});

test('a stored omitted identity compares equal to null', () => {
  const entry = { locator: SECOND.locator };
  const input = inputSnapshot(entry);
  assertMutation(input, enrollEntry(input, SECOND), [entry], false);
  assertMutation(input, withdrawEntry(input, SECOND), [], true);
});

test('both mutations reject invalid input snapshots', () => {
  const input = inputSnapshot(FIRST);
  for (const [invalid, reason] of [
    [{ ...input, schema: 2 }, /unsupported catalog schema/],
    [{ ...input, generation: '' }, /catalog snapshot is malformed/],
    [{ ...input, checksum: '0'.repeat(64) }, /catalog checksum mismatch/],
    [inputSnapshot(FIRST, { ...FIRST, registrationIdentity: NEW_IDENTITY }), /duplicate locator/],
    [inputSnapshot({ locator: 'project/..' }), /invalid project\/run locator/],
    [inputSnapshot({ ...FIRST, registrationIdentity: 'registration-v1' }), /invalid registration identity/],
  ]) {
    assert.throws(() => enrollEntry(invalid, SECOND), reason);
    assert.throws(() => withdrawEntry(invalid, SECOND), reason);
  }
});

test('both mutations reject invalid requested locators and identities', () => {
  const input = inputSnapshot();
  for (const mutate of [enrollEntry, withdrawEntry]) {
    for (const locator of ['../run', 'C:project/run', 'project/run.']) {
      assert.throws(() => mutate(input, { ...FIRST, locator }), /invalid project\/run locator/i);
    }
    for (const registrationIdentity of [undefined, 1, '', 'not-a-uuid', FIRST.registrationIdentity.toUpperCase(),
      FIRST.registrationIdentity.replace('-4abc', '-5abc'), FIRST.registrationIdentity.replace('-8def', '-7def'),
      FIRST.registrationIdentity + '\n']) {
      assert.throws(() => mutate(input, { ...FIRST, registrationIdentity }), /lowercase UUID v4 or null/);
    }
  }
});
