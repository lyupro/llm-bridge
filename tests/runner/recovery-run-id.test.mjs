/** Verifies the OW-098 D18 run ID contract for automatic recovery children. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { reserveRecoveryChild } from '../../src/home/lib/runner/recovery-launch.mjs';
import {
  isMarkedRunDirName, isRunId, newRunId, RUN_FOLDER_MARKER, RUN_ID_FILE,
} from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { json, parentRun, patch, put } from './recovery-fixtures.mjs';

function assertRunIdRecord(runDir) {
  const record = json(runDir, RUN_ID_FILE);
  assert.ok(isRunId(record.runId));
  assert.deepEqual(record, { version: 1, runId: record.runId });
  return record.runId;
}

test('reserves a marked child with its own ID and points argv at that folder', async () => {
  await withTempTree('recovery-run-id-', async (root) => {
    const slug = 'parent';
    const options = parentRun(root, '2026-10-16_100000.rid1_parent');
    patch(options.parentDir, 'status.json', { slug });
    patch(options.parentDir, 'worker.json', { slug });
    const parentId = newRunId();
    put(options.parentDir, RUN_ID_FILE, { version: 1, runId: parentId });
    const parentIdPath = path.join(options.parentDir, RUN_ID_FILE);
    const before = fs.readFileSync(parentIdPath);

    const result = await reserveRecoveryChild(options);

    assert.equal(result.reserved, true);
    const name = path.basename(result.childDir);
    assert.ok(isMarkedRunDirName(name));
    assert.ok(name.endsWith(RUN_FOLDER_MARKER + slug));
    assert.equal(result.order.args[result.order.args.indexOf('-o') + 1], path.join(result.childDir, 'result.json'));
    const childRunId = assertRunIdRecord(result.childDir);
    assert.notEqual(childRunId, parentId);
    const { recovery } = json(options.parentDir, 'status.json');
    assert.deepEqual(Object.keys(recovery), ['child', 'child_run_id', 'reserved_at', 'automatic']);
    assert.equal(recovery.child_run_id, childRunId);
    assert.equal(result.childRunId, childRunId);
    assert.deepEqual(fs.readFileSync(parentIdPath), before);
  });
});

test('reserves a marked child with a valid ID for a legacy parent', async () => {
  await withTempTree('recovery-legacy-parent-', async (root) => {
    const options = parentRun(root);
    const parentIdPath = path.join(options.parentDir, RUN_ID_FILE);
    assert.equal(isMarkedRunDirName(path.basename(options.parentDir)), false);
    assert.equal(fs.existsSync(parentIdPath), false);

    const result = await reserveRecoveryChild(options);

    assert.equal(result.reserved, true);
    assert.ok(isMarkedRunDirName(path.basename(result.childDir)));
    assertRunIdRecord(result.childDir);
    assert.equal(fs.existsSync(parentIdPath), false);
  });
});

test('run ID publication failure stops recovery after writing child status', async (t) => {
  await withTempTree('recovery-run-id-failure-', async (root) => {
    const options = parentRun(root);
    const parentStatusPath = path.join(options.parentDir, 'status.json');
    const before = fs.readFileSync(parentStatusPath);
    const failure = Object.assign(new Error('injected run ID publication failure'), { code: 'EIO' });
    const rename = fs.renameSync;
    let childDir;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === RUN_ID_FILE) {
        childDir = path.dirname(to);
        throw failure;
      }
      return rename(from, to);
    });

    await assert.rejects(() => reserveRecoveryChild(options), (error) => error === failure);
    assert.deepEqual(fs.readdirSync(childDir), ['status.json']);
    assert.equal(json(childDir, 'status.json').repository_identity_expected, true);
    assert.deepEqual(fs.readFileSync(parentStatusPath), before);
  });
});

test('same-second collision reserves a marked -2 child with a distinct ID', async (t) => {
  await withTempTree('recovery-run-id-collision-', async (root) => {
    const options = parentRun(root);
    const mkdir = fs.mkdirSync;
    const collidedRecord = { version: 1, runId: newRunId() };
    let collided;
    t.mock.method(fs, 'mkdirSync', (dir, settings) => {
      if (!settings && !collided && path.dirname(dir) === root) {
        collided = dir;
        mkdir(dir);
        put(dir, RUN_ID_FILE, collidedRecord);
        throw Object.assign(new Error('same-second collision'), { code: 'EEXIST' });
      }
      return mkdir(dir, settings);
    });

    const result = await reserveRecoveryChild(options);

    assert.equal(result.reserved, true);
    assert.ok(isMarkedRunDirName(path.basename(collided)));
    assert.equal(result.childDir, collided + '-2');
    assert.ok(isMarkedRunDirName(path.basename(result.childDir)));
    assert.notEqual(assertRunIdRecord(result.childDir), collidedRecord.runId);
    assert.deepEqual(json(collided, RUN_ID_FILE), collidedRecord);
  });
});
