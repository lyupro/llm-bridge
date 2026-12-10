import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { decodeBindingRecord, GIT_READ_PROTOCOL } from '../../src/home/lib/runner/git-binding.mjs';
import { inheritGitReadGrant } from '../../src/home/lib/runner/git-read-inherit.mjs';
import { publishGitReadBinding } from '../../src/home/lib/runner/git-read-publish.mjs';
import { withTempTree } from '../temp-tree.mjs';

const grant = {
  paths: { kind: 'listed', list: ['source.mjs'] },
  operations: ['status', 'diff-head'],
  target: { kind: 'uncommitted' },
  history: null,
};

function publishParent(parentDir) {
  const { recordFile, digest, launchId } = publishGitReadBinding({
    runDir: parentDir, grant, agent: 'codex-review', phase: 'default', repoRoot: parentDir,
    budgetMinutes: 10, now: new Date('2000-01-01T00:00:00Z'), homeRoot: parentDir,
  });
  return { record_file: recordFile, digest, launch_id: launchId };
}

function writeWorker(parentDir, worker) {
  fs.writeFileSync(path.join(parentDir, 'worker.json'), JSON.stringify(worker), 'utf8');
}

function assertInheritanceError(parentDir, reason) {
  assert.throws(() => inheritGitReadGrant(parentDir), (error) => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes(parentDir), error.message);
    assert.ok(error.message.includes(reason), error.message);
    return true;
  });
}

test('D32/D39 inherit the published grant, launch ID and home ID even after expiry', () => withTempTree('git-inherit-parent-', (parentDir) => {
  const binding = publishParent(parentDir);
  writeWorker(parentDir, { git_read: binding });
  const record = decodeBindingRecord(fs.readFileSync(binding.record_file), binding.digest);
  assert.deepEqual(inheritGitReadGrant(parentDir), { grant, parentLaunchId: binding.launch_id, homeId: record.homeId });
}));

test('D32 accepts null and absent worker bindings', () => withTempTree('git-inherit-legacy-', (parentDir) => {
  for (const worker of [{ git_read: null }, {}]) {
    writeWorker(parentDir, worker);
    assert.deepEqual(inheritGitReadGrant(parentDir), { grant: null, parentLaunchId: null, homeId: null });
  }
}));

test('D32 rejects changed binding bytes', () => withTempTree('git-inherit-changed-', (parentDir) => {
  const binding = publishParent(parentDir);
  writeWorker(parentDir, { git_read: binding });
  const bytes = fs.readFileSync(binding.record_file);
  bytes[0] ^= 1;
  fs.writeFileSync(binding.record_file, bytes);
  assertInheritanceError(parentDir, 'corrupt-binding');
}));

test('D32 rejects a wrong worker digest', () => withTempTree('git-inherit-digest-', (parentDir) => {
  const binding = publishParent(parentDir);
  writeWorker(parentDir, { git_read: { ...binding, digest: '0'.repeat(64) } });
  assertInheritanceError(parentDir, 'corrupt-binding');
}));

test('D32 rejects a binding with an unsupported protocol', () => withTempTree('git-inherit-protocol-', (parentDir) => {
  const binding = publishParent(parentDir);
  const raw = fs.readFileSync(binding.record_file, 'utf8');
  const changed = raw.replace(`"protocolVersion":${GIT_READ_PROTOCOL}`, `"protocolVersion":${GIT_READ_PROTOCOL + 1}`);
  assert.notEqual(changed, raw);
  fs.writeFileSync(binding.record_file, changed, 'utf8');
  const digest = createHash('sha256').update(changed, 'utf8').digest('hex');
  writeWorker(parentDir, { git_read: { ...binding, digest } });
  assertInheritanceError(parentDir, 'protocol-mismatch');
}));

test('D32 rejects a published record outside the parent folder', () => withTempTree('git-inherit-foreign-', (parentDir) =>
  withTempTree('git-inherit-other-', (otherDir) => {
    writeWorker(parentDir, { git_read: publishParent(otherDir) });
    assertInheritanceError(parentDir, 'foreign record path');
  })));

test('D32 rejects a mismatched worker launch ID', () => withTempTree('git-inherit-launch-', (parentDir) => {
  const binding = publishParent(parentDir);
  writeWorker(parentDir, { git_read: { ...binding, launch_id: 'other-launch' } });
  assertInheritanceError(parentDir, 'launch id mismatch');
}));

test('D32 reports missing worker and binding files with the parent folder', () => withTempTree('git-inherit-missing-', (parentDir) => {
  assertInheritanceError(parentDir, 'missing file');
  const binding = publishParent(parentDir);
  writeWorker(parentDir, { git_read: binding });
  fs.renameSync(binding.record_file, path.join(parentDir, 'moved.json'));
  assertInheritanceError(parentDir, 'missing file');
}));
