import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  OCCUPANCY_FORMAT_VERSION,
  OCCUPANCY_INVALID_REASONS,
  OCCUPANCY_MARKER_FILE,
  OCCUPANCY_STATES,
  buildOccupancyMarker,
  isOccupancyTreeKey,
  occupancyRecordFile,
  occupancySetDigest,
  validateOccupancyMarker,
  validateOccupancyRecord,
} from '../src/home/lib/occupancy-format.mjs';

const treeKey = '1'.repeat(64);
const otherKey = 'a'.repeat(64);
const expectedKey = { treeKey };
const idle = {
  format: 'llm-bridge-occupancy-record',
  version: 1,
  treeKey,
  state: 'idle',
  since: '2024-02-29T12:34:56.789Z',
};
const pending = {
  ...idle,
  state: 'pending',
  runDir: 'runs/example',
  runId: 'example',
  token: 'reservation-token',
  launcher: { pid: 123, startedAt: 123456 },
};
const active = {
  ...pending,
  state: 'active',
  worker: { pid: 456, startedAt: 123457 },
};

test('version, states, and filenames have fixed formats', () => {
  assert.equal(OCCUPANCY_FORMAT_VERSION, 1);
  assert.deepEqual(OCCUPANCY_STATES, ['idle', 'pending', 'active']);
  assert.ok(Object.isFrozen(OCCUPANCY_STATES));
  assert.equal(OCCUPANCY_MARKER_FILE, 'marker.json');
  assert.equal(isOccupancyTreeKey(otherKey), true);
  assert.equal(occupancyRecordFile(otherKey), `${otherKey}.json`);

  for (const badKey of ['g'.repeat(64), treeKey.slice(1), otherKey.toUpperCase(), `${treeKey.slice(1)}\n`, null]) {
    assert.equal(isOccupancyTreeKey(badKey), false);
    assert.throws(() => occupancyRecordFile(badKey), TypeError);
    assert.throws(() => occupancySetDigest([badKey]), TypeError);
  }
});

test('set digest hashes the versioned preimage in code-unit order', () => {
  const keys = Object.freeze([otherKey, treeKey]);
  const preimage = `llm-bridge-occupancy-set:v1\n${treeKey}\n${otherKey}`;
  const expected = createHash('sha256').update(preimage).digest('hex');
  assert.equal(occupancySetDigest(keys), expected);
  assert.equal(occupancySetDigest([treeKey, otherKey]), expected);
  assert.throws(() => occupancySetDigest([treeKey, otherKey, treeKey]), TypeError);
  assert.throws(() => occupancySetDigest(Array(1)), TypeError);
  assert.throws(() => occupancySetDigest(treeKey), TypeError);
});

test('the D43 empty set uses the prefix alone as the digest preimage', () => {
  const expected = createHash('sha256').update('llm-bridge-occupancy-set:v1\n').digest('hex');
  assert.equal(occupancySetDigest([]), expected);
  assert.deepEqual(buildOccupancyMarker({ treeKeys: [] }), {
    format: 'llm-bridge-occupancy-marker',
    version: 1,
    count: 0,
    digest: expected,
  });
});

test('a frozen marker round trips through its JSON shape', () => {
  const marker = buildOccupancyMarker({ treeKeys: [treeKey, otherKey] });
  assert.ok(Object.isFrozen(marker));
  assert.deepEqual(marker, {
    format: 'llm-bridge-occupancy-marker',
    version: 1,
    count: 2,
    digest: occupancySetDigest([treeKey, otherKey]),
  });
  const decoded = JSON.parse(JSON.stringify(marker));
  assert.deepEqual(validateOccupancyMarker(decoded), { ok: true, marker });
});

test('marker validation rejects each invalid shape', () => {
  const marker = buildOccupancyMarker({ treeKeys: [treeKey] });
  const cases = [
    [null, 'not-object'],
    [[], 'not-object'],
    [{ ...marker, format: 'other' }, 'wrong-format'],
    [{ ...marker, version: 2 }, 'unknown-version'],
    [{ ...marker, version: '1' }, 'unknown-version'],
    [{ ...marker, count: -1 }, 'bad-count'],
    [{ ...marker, count: 1.5 }, 'bad-count'],
    [{ ...marker, count: '1' }, 'bad-count'],
    [{ ...marker, digest: otherKey.toUpperCase() }, 'bad-digest'],
    [{ ...marker, digest: 'abc' }, 'bad-digest'],
  ];
  for (const [value, reason] of cases) {
    assert.deepEqual(validateOccupancyMarker(value), { ok: false, reason });
  }
});

test('idle, pending, and active records validate', () => {
  for (const record of [idle, pending, active]) {
    assert.deepEqual(validateOccupancyRecord(record, expectedKey), { ok: true, record });
  }
  for (const since of ['2024-02-29', '2024-02-29T13:34:56+01:00']) {
    const record = { ...idle, since };
    assert.deepEqual(validateOccupancyRecord(record, expectedKey), { ok: true, record });
  }
});

test('record validation rejects each invalid shape', () => {
  const { since, ...idleWithoutSince } = idle;
  const cases = [
    [null, 'not-object'],
    [[], 'not-object'],
    [{ ...idle, format: 'other' }, 'wrong-format'],
    [{ ...idle, version: 2 }, 'unknown-version'],
    [{ ...idle, treeKey: otherKey }, 'key-mismatch'],
    [{ ...idle, state: 'unknown' }, 'unknown-state'],
    [idleWithoutSince, 'missing-field'],
    [{ ...pending, state: 'active' }, 'missing-field'],
    [{ ...pending, launcher: { pid: 123 } }, 'missing-field'],
    [{ ...idle, since: 'February 29, 2024' }, 'bad-field'],
    [{ ...idle, since: '2023-02-29T12:34:56Z' }, 'bad-field'],
    [{ ...idle, since: '2024-02-29T25:00:00Z' }, 'bad-field'],
    [{ ...idle, since: `${since}\n` }, 'bad-field'],
    [{ ...idle, since: `${since}T` }, 'bad-field'],
    [{ ...pending, runDir: '' }, 'bad-field'],
    [{ ...pending, runId: '' }, 'bad-field'],
    [{ ...pending, token: '' }, 'bad-field'],
    [{ ...pending, launcher: [] }, 'bad-field'],
    [{ ...pending, launcher: { ...pending.launcher, pid: 0 } }, 'bad-field'],
    [{ ...active, worker: { ...active.worker, pid: 1.5 } }, 'bad-field'],
    [{ ...active, worker: { ...active.worker, startedAt: '123457' } }, 'bad-field'],
    [{ ...active, worker: { ...active.worker, startedAt: Infinity } }, 'bad-field'],
    [{ ...idle, futureField: true }, 'extra-field'],
    [{ ...pending, worker: active.worker }, 'extra-field'],
    [{ ...active, worker: { ...active.worker, futureField: true } }, 'extra-field'],
  ];
  for (const [value, reason] of cases) {
    assert.deepEqual(validateOccupancyRecord(value, expectedKey), { ok: false, reason });
  }
  const malformedKey = { treeKey: 'abc' };
  assert.deepEqual(
    validateOccupancyRecord({ ...idle, ...malformedKey }, malformedKey),
    { ok: false, reason: 'key-mismatch' },
  );
});

test('invalid reasons share a frozen list across both validators', () => {
  assert.ok(Object.isFrozen(OCCUPANCY_INVALID_REASONS));
  assert.deepEqual([...OCCUPANCY_INVALID_REASONS].sort(), [
    'bad-count', 'bad-digest', 'bad-field', 'extra-field', 'key-mismatch', 'missing-field',
    'not-object', 'unknown-state', 'unknown-version', 'wrong-format',
  ]);
});

test('the occupancy format source has no node:fs dependency', () => {
  const source = readFileSync(new URL('../src/home/lib/occupancy-format.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /['"]node:fs(?:\/[^'"]*)?['"]/);
});
