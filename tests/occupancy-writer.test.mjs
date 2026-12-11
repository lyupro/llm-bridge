import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeHomeJsonAtomic } from '../src/home/lib/atomic-json.mjs';
import { resolveOccupancyRoot } from '../src/home/lib/brand-home.mjs';
import {
  buildOccupancyMarker,
  OCCUPANCY_FORMAT_VERSION,
  OCCUPANCY_MARKER_FILE,
  occupancyRecordFile,
} from '../src/home/lib/occupancy-format.mjs';
import { createOccupancyWriter } from '../src/home/lib/occupancy-writer.mjs';
import { makeTempTree } from './temp-tree.mjs';

test('publishes the marker and a record through the registered atomic writer', () => {
  const root = path.join(makeTempTree('occupancy-writer-'), 'occupancy');
  fs.mkdirSync(root);
  const writer = createOccupancyWriter({ root });
  const treeKey = '1234567890abcdef'.repeat(4);
  const marker = buildOccupancyMarker({ treeKeys: [treeKey] });
  const record = {
    format: 'llm-bridge-occupancy-record',
    version: OCCUPANCY_FORMAT_VERSION,
    treeKey,
    state: 'idle',
    since: '2026-12-11T00:00:00Z',
  };
  const recordName = occupancyRecordFile(treeKey);
  for (const [name, value] of [[OCCUPANCY_MARKER_FILE, marker], [recordName, record]]) {
    const file = path.join(root, name);
    writeHomeJsonAtomic(writer, 'occupancy', file, value, { parent: 'existing' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), value);
  }
  assert.deepEqual(fs.readdirSync(root).sort(), [OCCUPANCY_MARKER_FILE, recordName].sort());
});

test('refuses other ids, undeclared names and paths outside the root before writing', () => {
  const tree = makeTempTree('occupancy-writer-refused-');
  const root = path.join(tree, 'occupancy');
  const writer = createOccupancyWriter({ root });
  const attempts = [
    ['config', path.join(root, OCCUPANCY_MARKER_FILE)],
    ['config', path.join(root, 'config.json')],
    ['occupancy', path.join(root, `${'g'.repeat(64)}.json`)],
    ['occupancy', path.join(root, 'nested', OCCUPANCY_MARKER_FILE)],
    ['occupancy', path.join(tree, OCCUPANCY_MARKER_FILE)],
  ];
  for (const [id, file] of attempts) {
    const options = id === 'occupancy' ? { parent: 'existing' } : undefined;
    assert.throws(() => writeHomeJsonAtomic(writer, id, file, {}, options), { code: 'EHOMEREGISTRY' });
  }
  assert.throws(() => writer.mkdirSync('config', root), { code: 'EHOMEREGISTRY' });
  assert.throws(() => writer.mkdirSync('occupancy', path.join(root, 'nested')), { code: 'EHOMEREGISTRY' });
  assert.deepEqual(fs.readdirSync(tree), []);
});

test('the default occupancy writer uses the OS user profile', (t) => {
  const homedir = makeTempTree('occupancy-profile-');
  t.mock.method(os, 'userInfo', () => ({ homedir }));
  const writer = createOccupancyWriter();
  const root = resolveOccupancyRoot({ userHomedir: homedir });
  assert.doesNotThrow(() => writer.assertArtifact('occupancy', path.join(root, OCCUPANCY_MARKER_FILE)));
  assert.throws(
    () => writer.assertArtifact('occupancy', path.join(homedir, OCCUPANCY_MARKER_FILE)),
    { code: 'EHOMEREGISTRY' },
  );
  assert.deepEqual(fs.readdirSync(homedir), []);
});
