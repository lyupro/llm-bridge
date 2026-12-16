import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  buildOccupancyMarker,
  OCCUPANCY_EVIDENCE_FILE,
  OCCUPANCY_FORMAT_VERSION,
  OCCUPANCY_MARKER_FILE,
  occupancyRecordFile,
} from '../src/home/lib/occupancy-format.mjs';
import { buildOccupancyEvidence } from '../src/home/lib/occupancy-evidence.mjs';
import { decideTreeAdmission, readOccupancyStore } from '../src/home/lib/occupancy-store.mjs';
import { makeTempTree } from './temp-tree.mjs';

const treeKeys = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
const newTreeKey = 'd'.repeat(64);
const recordName = occupancyRecordFile(treeKeys[0]);
const temporaryId = '12345678-9abc-4def-8123-456789abcdef';

function recordFor(treeKey) {
  return {
    format: 'llm-bridge-occupancy-record',
    version: OCCUPANCY_FORMAT_VERSION,
    treeKey,
    state: 'idle',
    since: '2026-12-11T00:00:00Z',
  };
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
}

function makeConsistentStore() {
  const root = makeTempTree('occupancy-store-');
  const marker = buildOccupancyMarker({ treeKeys });
  const markerPath = path.join(root, OCCUPANCY_MARKER_FILE);
  const recordPath = path.join(root, recordName);
  writeJson(markerPath, marker);
  for (const treeKey of treeKeys) {
    writeJson(path.join(root, occupancyRecordFile(treeKey)), recordFor(treeKey));
  }
  return { root, marker, markerPath, recordPath };
}

test('a missing root needs account repair', async () => {
  const root = path.join(makeTempTree('occupancy-store-absent-'), 'missing');
  const store = await readOccupancyStore({ root });
  assert.deepEqual(store, { status: 'absent', marker: null, records: new Map(), problems: [] });
  assert.deepEqual(decideTreeAdmission(store, newTreeKey), { verdict: 'needs-account-repair' });
  assert.equal(fs.existsSync(root), false);
});

test('a directory with no files or only writer temporaries needs account repair', async () => {
  const root = makeTempTree('occupancy-store-empty-');
  const expected = { status: 'empty', marker: null, records: new Map(), problems: [] };
  assert.deepEqual(await readOccupancyStore({ root }), expected);

  const temporary = `${OCCUPANCY_MARKER_FILE}.${temporaryId}.tmp`;
  fs.writeFileSync(path.join(root, temporary), '{', 'utf8');
  const store = await readOccupancyStore({ root });
  assert.deepEqual(store, expected);
  assert.deepEqual(decideTreeAdmission(store, newTreeKey), { verdict: 'needs-account-repair' });
  assert.deepEqual(fs.readdirSync(root), [temporary]);
});

test('a valid empty marker permits the first tree to enroll', async () => {
  const root = makeTempTree('occupancy-store-initialized-');
  const marker = buildOccupancyMarker({ treeKeys: [] });
  writeJson(path.join(root, OCCUPANCY_MARKER_FILE), marker);

  const store = await readOccupancyStore({ root });
  assert.deepEqual(store, { status: 'consistent', marker, records: new Map(), problems: [] });
  assert.deepEqual(decideTreeAdmission(store, newTreeKey), { verdict: 'new-tree' });
});

test('a matching three-record store admits enrolled and new trees and ignores writer temporaries', async () => {
  const { root, marker } = makeConsistentStore();
  fs.writeFileSync(path.join(root, `${recordName}.${temporaryId}.tmp`), '{', 'utf8');

  const store = await readOccupancyStore({ root });
  const records = new Map(treeKeys.map((key) => [key, recordFor(key)]));
  assert.deepEqual(store, { status: 'consistent', marker, records, problems: [] });
  assert.deepEqual(decideTreeAdmission(store, treeKeys[0]), {
    verdict: 'enrolled',
    record: recordFor(treeKeys[0]),
  });
  assert.deepEqual(decideTreeAdmission(store, newTreeKey), { verdict: 'new-tree' });
});

test('valid and corrupt evidence stay outside the occupancy set and are never opened', async (t) => {
  const { root: consistent } = makeConsistentStore();
  const { root: inconsistent, markerPath } = makeConsistentStore();
  writeJson(markerPath, buildOccupancyMarker({ treeKeys: [] }));
  const empty = makeTempTree('occupancy-store-evidence-only-');
  const lstat = t.mock.method(fsp, 'lstat');

  const drive = 'C:\\';
  const evidence = buildOccupancyEvidence({
    platform: 'win32',
    root: drive,
    account: { username: 'SYSTEM', homedir: 'C:\\Windows\\System32\\config\\systemprofile' },
    chain: [{ path: drive, dev: '42', ino: '1' }],
    facts: {
      requested: drive,
      userSid: 'S-1-5-18',
      components: [{ path: drive, attributes: 16, sddl: 'O:SYD:(A;;FA;;;SY)' }],
      disk: { fileSystem: 'NTFS', driveType: 3, volumeSerial: '0000002A' },
      shellFolders: {},
      syncRoots: [],
      profile: { roaming: false, status: 0 },
    },
    scriptDigest: 'a'.repeat(64),
    bootTimeMs: 1_798_000_000_000,
    issuedAtMs: 1_798_000_060_000,
  });

  for (const [root, status] of [[consistent, 'consistent'], [inconsistent, 'inconsistent'], [empty, 'empty']]) {
    const baseline = await readOccupancyStore({ root });
    assert.equal(baseline.status, status);
    const file = path.join(root, OCCUPANCY_EVIDENCE_FILE);
    fs.writeFileSync(file + '.' + temporaryId + '.tmp', '{', 'utf8');
    for (const content of [JSON.stringify(evidence), '{']) {
      fs.writeFileSync(file, content, 'utf8');
      assert.deepEqual(await readOccupancyStore({ root }), baseline);
    }
    assert.ok(lstat.mock.calls.every(({ arguments: [entry] }) => entry !== file));
  }
});

const damagedStores = [
  {
    name: 'a record is deleted',
    damage: ({ recordPath }) => fs.unlinkSync(recordPath),
    entry: OCCUPANCY_MARKER_FILE,
    reason: 'set-mismatch',
  },
  {
    name: 'a record has a different key from its filename',
    damage: ({ recordPath }) => writeJson(recordPath, recordFor(newTreeKey)),
    entry: recordName,
    reason: 'key-mismatch',
  },
  {
    name: 'the marker digest is changed',
    damage: ({ markerPath, marker }) => writeJson(markerPath, { ...marker, digest: '0'.repeat(64) }),
    entry: OCCUPANCY_MARKER_FILE,
    reason: 'set-mismatch',
  },
  {
    name: 'the marker count is changed',
    damage: ({ markerPath, marker }) => writeJson(markerPath, { ...marker, count: marker.count + 1 }),
    entry: OCCUPANCY_MARKER_FILE,
    reason: 'set-mismatch',
  },
  {
    name: 'an unknown file appears',
    damage: ({ root }) => fs.writeFileSync(path.join(root, 'unexpected'), '', 'utf8'),
    entry: 'unexpected',
    reason: 'unknown-entry',
  },
  {
    name: 'a temporary-looking file has an unrecognized target',
    damage: ({ root }) => fs.writeFileSync(path.join(root, `other.json.${temporaryId}.tmp`), '', 'utf8'),
    entry: `other.json.${temporaryId}.tmp`,
    reason: 'unknown-entry',
  },
  {
    name: 'a record has a future version',
    damage: ({ recordPath }) => writeJson(recordPath, { ...recordFor(treeKeys[0]), version: 2 }),
    entry: recordName,
    reason: 'unknown-version',
  },
  {
    name: 'a directory replaces a record',
    damage: ({ recordPath }) => {
      fs.unlinkSync(recordPath);
      fs.mkdirSync(recordPath);
    },
    entry: recordName,
    reason: 'unreadable',
  },
  {
    name: 'a record contains malformed JSON',
    damage: ({ recordPath }) => fs.writeFileSync(recordPath, '{', 'utf8'),
    entry: recordName,
    reason: 'not-object',
  },
  {
    name: 'the marker is missing',
    damage: ({ markerPath }) => fs.unlinkSync(markerPath),
    entry: OCCUPANCY_MARKER_FILE,
    reason: 'marker-missing',
  },
  {
    name: 'the marker contains malformed JSON',
    damage: ({ markerPath }) => fs.writeFileSync(markerPath, '{', 'utf8'),
    entry: OCCUPANCY_MARKER_FILE,
    reason: 'not-object',
  },
  {
    name: 'the marker has a future version',
    damage: ({ markerPath, marker }) => writeJson(markerPath, { ...marker, version: 2 }),
    entry: OCCUPANCY_MARKER_FILE,
    reason: 'unknown-version',
  },
];

for (const { name, damage, entry, reason } of damagedStores) {
  test(`a consistent three-record store becomes inconsistent when ${name}`, async () => {
    const fixture = makeConsistentStore();
    assert.equal((await readOccupancyStore(fixture)).status, 'consistent');
    damage(fixture);

    const store = await readOccupancyStore(fixture);
    assert.equal(store.status, 'inconsistent');
    assert.deepEqual(store.problems, [{ entry, reason }]);
    assert.deepEqual(decideTreeAdmission(store, newTreeKey), { verdict: 'needs-repair', problems: store.problems });
    assert.deepEqual(decideTreeAdmission(store, treeKeys[1]), { verdict: 'needs-repair', problems: store.problems });
  });
}

test('a store with multiple failures reports each finding', async () => {
  const { root, markerPath, recordPath } = makeConsistentStore();
  fs.unlinkSync(markerPath);
  fs.writeFileSync(recordPath, '{', 'utf8');
  fs.mkdirSync(path.join(root, 'unknown'));

  const store = await readOccupancyStore({ root });
  assert.equal(store.status, 'inconsistent');
  assert.deepEqual(store.problems.map(({ entry, reason }) => [entry, reason]).sort(), [
    [recordName, 'not-object'],
    [OCCUPANCY_MARKER_FILE, 'marker-missing'],
    ['unknown', 'unknown-entry'],
  ].sort());
  assert.equal(store.marker, null);
  assert.deepEqual(store.records, new Map(treeKeys.slice(1).map((key) => [key, recordFor(key)])));
});

test('a root that is a file is inconsistent', async () => {
  const root = path.join(makeTempTree('occupancy-store-file-'), 'root');
  fs.writeFileSync(root, '', 'utf8');
  assert.deepEqual(await readOccupancyStore({ root }), {
    status: 'inconsistent',
    marker: null,
    records: new Map(),
    problems: [{ entry: root, reason: 'not-directory' }],
  });
});

test('a root listing failure other than ENOENT reports unreadable', async (t) => {
  const root = makeTempTree('occupancy-store-unreadable-');
  const readdir = t.mock.method(fsp, 'readdir', async (entry) => {
    assert.equal(entry, root);
    throw Object.assign(new Error('Access denied'), { code: 'EACCES' });
  });
  assert.deepEqual(await readOccupancyStore({ root }), {
    status: 'inconsistent',
    marker: null,
    records: new Map(),
    problems: [{ entry: root, reason: 'unreadable' }],
  });
  assert.equal(readdir.mock.callCount(), 1);
});

test('a record lost after the single root listing is reported as unreadable', async (t) => {
  const { root, recordPath } = makeConsistentStore();
  const listRoot = fsp.readdir;
  const readdir = t.mock.method(fsp, 'readdir', async (...args) => {
    const entries = await listRoot(...args);
    fs.unlinkSync(recordPath);
    return entries;
  });

  const store = await readOccupancyStore({ root });
  assert.equal(readdir.mock.callCount(), 1);
  assert.equal(store.status, 'inconsistent');
  assert.deepEqual(store.problems, [{ entry: recordName, reason: 'unreadable' }]);
  assert.deepEqual(decideTreeAdmission(store, treeKeys[0]), { verdict: 'needs-repair', problems: store.problems });
});
