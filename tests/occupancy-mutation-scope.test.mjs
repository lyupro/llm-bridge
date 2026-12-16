import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { readJsonFile } from '../src/home/lib/json-file.mjs';
import { occupancyChainSnapshot } from '../src/home/lib/occupancy-chain.mjs';
import { buildOccupancyMarker, OCCUPANCY_MARKER_FILE, occupancyRecordFile } from '../src/home/lib/occupancy-format.mjs';
import { applyOccupancyMutation } from '../src/home/lib/occupancy-mutation.mjs';
import { issueOccupancyQualification } from '../src/home/lib/occupancy-qualification.mjs';
import { withTempTree } from './temp-tree.mjs';

const markerPublication = { file: OCCUPANCY_MARKER_FILE, record: buildOccupancyMarker({ treeKeys: [] }) };
const treeKey = 'a'.repeat(64);
const recordPublication = { file: occupancyRecordFile(treeKey), record: { treeKey, state: 'idle' } };

function withRestrictedRoot(work) {
  return withTempTree('occupancy-mutation-scope-', async (tree) => {
    const root = await fs.realpath(tree);
    const platform = process.platform;
    const snapshot = await occupancyChainSnapshot(root, { platform, lstat: fs.lstat });
    assert.equal(snapshot.ok, true, snapshot.reason);
    const qualification = issueOccupancyQualification({
      root, platform, chain: snapshot.chain, startedAt: 0, files: [markerPublication.file],
    });
    const apply = (publications, options = {}) => applyOccupancyMutation(qualification, () => ({
      ok: true, publications,
    }), {
      root, platform, now: () => 0, withSetLock: async (run) => ({ held: true, value: await run() }), ...options,
    });
    return work({ root, apply });
  });
}

test('a restricted qualification publishes its allowed file', () => withRestrictedRoot(async ({ root, apply }) => {
  assert.deepEqual(await apply([markerPublication]), { ok: true, published: [markerPublication.file] });
  assert.deepEqual(await readJsonFile(path.join(root, markerPublication.file)), markerPublication.record);
}));

for (const [label, publications] of [
  ['alone', [recordPublication]],
  ['after an allowed file', [markerPublication, recordPublication]],
]) {
  test('a restricted qualification refuses an out-of-scope file ' + label, () => withRestrictedRoot(async ({ root, apply }) => {
    assert.deepEqual(await apply(publications), {
      ok: false, reason: 'storage-unverified', detail: 'qualification-scope',
    });
    assert.deepEqual(await fs.readdir(root), []);
  }));
}

for (const ageMs of [15_000, 15_001]) {
  test('checks the age again after the awaited storage checks at ' + ageMs + ' ms', (t) => withRestrictedRoot(async ({ root, apply }) => {
    const open = fs.open;
    let heldDirectory;
    t.mock.method(fs, 'open', async (entry, ...args) => {
      const handle = await open(entry, ...args);
      if (entry === root) heldDirectory = handle;
      return handle;
    });
    let time = 14_999;
    const result = await apply([markerPublication], {
      now: () => time,
      async lstat(entry, options) {
        const stats = await fs.lstat(entry, options);
        if (entry === root) time = ageMs;
        return stats;
      },
    });
    assert.equal(heldDirectory?.fd, -1);
    if (ageMs === 15_000) {
      assert.deepEqual(result, { ok: true, published: [markerPublication.file] });
      assert.deepEqual(await fs.readdir(root), [markerPublication.file]);
    } else {
      assert.deepEqual(result, { ok: false, reason: 'storage-unverified', detail: 'qualification-stale', ageMs });
      assert.deepEqual(await fs.readdir(root), []);
    }
  }));
}
