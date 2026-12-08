/** Plan_85 D32: automatic continuation inherits the parent's frozen Git-read grant. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { decodeBindingRecord } from '../../src/home/lib/runner/git-binding.mjs';
import { GIT_READ_RECORD_FILE, publishGitReadBinding } from '../../src/home/lib/runner/git-read-publish.mjs';
import { reserveRecoveryChild } from '../../src/home/lib/runner/recovery-launch.mjs';
import { writeWorkerOrder } from '../../src/home/lib/runner/worker-order.mjs';
import { withTempTree } from '../temp-tree.mjs';

const THREAD = '12345678-1234-1234-1234-123456789abc';
const STOPPED_AT = '2026-10-16T10:00:00.000Z';
const RESERVED_AT = '2026-10-17T12:00:00.000Z';
const GRANT = {
  paths: { kind: 'listed', list: ['source.mjs'] },
  operations: ['status', 'diff-head'],
  target: { kind: 'uncommitted' },
  history: null,
};

const json = (dir, name) => readJsonFileSync(path.join(dir, name));

function parentRun(root, grant) {
  const parentDir = path.join(root, 'parent');
  const homeRoot = path.join(root, 'home');
  fs.mkdirSync(parentDir);
  fs.mkdirSync(homeRoot);
  const agent = 'codex-advisor';
  const phase = 'advise';
  const status = {
    state: 'finished', agent, phase, slug: 'parent', repo: root, order_id: 'recovery-order',
    task_hash: 'frozen-task-hash', task_hash_scheme: 'frozen-scheme',
    started_at: '2026-10-16T09:00:00.000Z', finished_at: STOPPED_AT, status: 'FAIL',
  };
  const meta = {
    continuation_eligibility: { automatic: { allowed: true } }, session_id: THREAD,
    stop: { session: { last_record_at: STOPPED_AT } },
    situation: { kind: 'silent-stall-candidate' },
  };
  for (const [file, contents] of Object.entries({
    'status.json': JSON.stringify(status),
    'meta.json': JSON.stringify(meta),
    'events.jsonl': `${JSON.stringify({ type: 'thread.started', thread_id: THREAD })}\n`,
    'task.md': '# Frozen task\n',
    'schema.json': '{"type":"object"}',
    'advisor-task.json': '{"question":"frozen"}',
    'env.json': '{}',
  })) {
    fs.writeFileSync(path.join(parentDir, file), contents, 'utf8');
  }
  const gitRead = publishGitReadBinding({
    runDir: parentDir, grant, agent, phase, repoRoot: root,
    budgetMinutes: 25, now: new Date(STOPPED_AT), homeRoot,
  });
  writeWorkerOrder(parentDir, {
    agent, phase, slug: status.slug, orderId: status.order_id, repo: root, isGitRepo: true,
    budgetMinutes: 25, recoveryPolicy: { budget_ms: 12 * 60_000 }, gitRead,
    profile: { model: 'frozen-test-model', effort: 'high', speed: 'fast' }, args: ['old'],
  });
  return {
    parentDir, homeRoot, meta, platform: 'linux', now: () => new Date(RESERVED_AT),
    readSession: () => ({ state: 'observed', last_record_at: STOPPED_AT }),
  };
}

test('D32 publishes the same grant with a fresh child launch id, digest and expiry', () =>
  withTempTree('recovery-git-read-', (root) => {
    const options = parentRun(root, GRANT);
    const parent = json(options.parentDir, 'worker.json').git_read;
    const result = reserveRecoveryChild(options);
    assert.equal(result.reserved, true, JSON.stringify(result));
    const child = json(result.childDir, 'worker.json').git_read;
    assert.deepEqual(result.order.git_read, child);
    assert.notEqual(child.launch_id, parent.launch_id);
    assert.notEqual(child.digest, parent.digest);
    assert.notEqual(child.expires_at, parent.expires_at);
    assert.equal(child.expires_at, '2026-10-17T12:22:00.000Z');
    const recordFile = path.join(result.childDir, GIT_READ_RECORD_FILE);
    assert.equal(child.record_file, recordFile);
    const record = decodeBindingRecord(fs.readFileSync(recordFile), child.digest);
    assert.equal(record.launchId, child.launch_id);
    assert.equal(record.expiresAt, child.expires_at);
    assert.deepEqual(record.grant, decodeBindingRecord(fs.readFileSync(parent.record_file), parent.digest).grant);
    assert.deepEqual(record.grant, GRANT);
  }));

test('D32 reserves an ungranted child without a binding record', () =>
  withTempTree('recovery-git-read-null-', (root) => {
    const options = parentRun(root, null);
    const result = reserveRecoveryChild({ ...options, homeRoot: path.join(root, 'missing-home') });
    assert.equal(result.reserved, true, JSON.stringify(result));
    assert.equal(json(result.childDir, 'worker.json').git_read, null);
    assert.equal(fs.existsSync(path.join(result.childDir, GIT_READ_RECORD_FILE)), false);
  }));

test('D32 refuses a corrupt parent binding before creating a child', () =>
  withTempTree('recovery-git-read-corrupt-', (root) => {
    const options = parentRun(root, GRANT);
    const { record_file: recordFile } = json(options.parentDir, 'worker.json').git_read;
    fs.writeFileSync(recordFile, '{}', 'utf8');
    const before = fs.readdirSync(root).sort();
    const result = reserveRecoveryChild(options);
    assert.equal(result.reserved, false);
    assert.equal(result.reason, 'git-read-unusable');
    assert.match(result.details.message, /corrupt-binding/);
    assert.deepEqual(fs.readdirSync(root).sort(), before);
    assert.equal(Object.hasOwn(json(options.parentDir, 'status.json'), 'recovery'), false);
  }));

test('D32 records a pre-start failure when the child binding cannot be published', () =>
  withTempTree('recovery-git-read-failure-', (root) => {
    const options = parentRun(root, GRANT);
    const result = reserveRecoveryChild({ ...options, homeRoot: path.join(root, 'missing-home') });
    assert.equal(result.reserved, false);
    assert.equal(result.reason, 'git-read-publication');
    const { child, message } = result.details;
    assert.match(message, /Git-read binding home does not exist/);
    const childDir = path.join(root, child);
    assert.equal(json(childDir, 'status.json').state, 'aborted_pre_start');
    const verdict = json(childDir, 'meta.json');
    assert.equal(verdict.status, 'FAIL');
    assert.equal(verdict.reason, orderDiagnosticMessage('git-read-binding-publication', { message }));
    assert.equal(fs.existsSync(path.join(childDir, 'worker.json')), false);
    assert.equal(Object.hasOwn(json(options.parentDir, 'status.json'), 'recovery'), false);
  }));
