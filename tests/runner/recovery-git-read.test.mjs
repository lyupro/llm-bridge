/** Plan_85 D32/D39: automatic continuation inherits the grant and verifies its own delivery permission. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { decodeBindingRecord } from '../../src/home/lib/runner/git-binding.mjs';
import { READ_PROMPT_PROTOCOL } from '../../src/home/lib/runner/git-read-prompt.mjs';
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
const readRecord = (binding) => decodeBindingRecord(fs.readFileSync(binding.record_file), binding.digest);
const enabledDelivery = (homeId) => ({ enabled: true, preflight_outcome: 'ok', preflight_home_id: homeId });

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
    readPromptProtocol: READ_PROMPT_PROTOCOL,
    profile: { model: 'frozen-test-model', effort: 'high', speed: 'fast' }, args: ['old'],
  });
  return {
    parentDir, homeRoot, meta, platform: 'linux', now: () => new Date(RESERVED_AT),
    readSession: () => ({ state: 'observed', last_record_at: STOPPED_AT }),
  };
}

function setParentDelivery({ parentDir }, deliveryFor) {
  const order = json(parentDir, 'worker.json');
  const { homeId } = readRecord(order.git_read);
  const delivery = deliveryFor(homeId);
  if (delivery === undefined) delete order.git_read.delivery;
  else order.git_read.delivery = delivery;
  fs.writeFileSync(path.join(parentDir, 'worker.json'), JSON.stringify(order), 'utf8');
  return homeId;
}

function assertRefusedBeforeReservation(root, options, reason) {
  const folders = fs.readdirSync(root).sort();
  const readParent = (file) => fs.readFileSync(path.join(options.parentDir, file), 'utf8');
  const status = readParent('status.json');
  const meta = readParent('meta.json');
  const result = reserveRecoveryChild(options);
  assert.equal(result.reserved, false);
  assert.equal(result.reason, reason);
  assert.deepEqual(fs.readdirSync(root).sort(), folders);
  assert.equal(readParent('status.json'), status);
  assert.equal(readParent('meta.json'), meta);
  return result.details;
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

for (const [label, deliveryFor] of [
  ['absent', () => undefined],
  ['disabled', (homeId) => ({ ...enabledDelivery(homeId), enabled: false })],
  ['malformed', () => ({ enabled: true, preflight_outcome: 'ok', preflight_home_id: null })],
]) {
  test(`D39 reserves a child without preflight or delivery when parent permission is ${label}`, () =>
    withTempTree('recovery-delivery-off-', (root) => {
      const options = parentRun(root, GRANT);
      setParentDelivery(options, deliveryFor);
      const result = reserveRecoveryChild(options);
      assert.equal(result.reserved, true, JSON.stringify(result));
      assert.equal(json(result.childDir, 'worker.json').git_read.delivery, null);
      assert.equal(result.order.git_read.delivery, null);
    }));
}

test('D39 freezes successful child delivery against the shared binding home ID', () =>
  withTempTree('recovery-delivery-ok-', (root) => {
    const options = parentRun(root, GRANT);
    const homeId = setParentDelivery(options, enabledDelivery);
    const result = reserveRecoveryChild({ ...options, childPreflight: { outcome: 'ok', homeId } });
    assert.equal(result.reserved, true, JSON.stringify(result));
    const binding = json(result.childDir, 'worker.json').git_read;
    assert.deepEqual(binding.delivery, enabledDelivery(homeId));
    assert.deepEqual(result.order.git_read, binding);
    assert.equal(readRecord(binding).homeId, homeId);
  }));

for (const [label, childPreflight, outcome] of [
  ['refused', { outcome: 'refused', cause: 'exit-status', expected: 0, observed: 1 }, 'refused'],
  ['skipped', { outcome: 'skipped' }, 'skipped'],
  ['exception', new Error('preflight failed\n' + 'x'.repeat(200)), 'exception'],
  ['missing', undefined, 'unknown'],
  ['successful without a home ID', { outcome: 'ok' }, 'ok'],
]) {
  test(`D39 refuses before reserving a child when its required preflight is ${label}`, () =>
    withTempTree('recovery-delivery-refused-', (root) => {
      const options = parentRun(root, GRANT);
      setParentDelivery(options, enabledDelivery);
      const details = assertRefusedBeforeReservation(root, { ...options, childPreflight }, 'git-read-preflight');
      assert.equal(details.outcome, outcome);
      if (outcome === 'refused') {
        assert.deepEqual(details, { outcome, cause: 'exit-status', expected: '0', observed: '1' });
      } else if (outcome === 'exception') {
        assert.equal(details.observed, `preflight failed ${'x'.repeat(143)}`);
      }
    }));
}

test('D39 refuses before reserving a child if preflight finds a different home', () =>
  withTempTree('recovery-delivery-home-', (root) => {
    const options = parentRun(root, GRANT);
    const homeId = setParentDelivery(options, enabledDelivery);
    const childPreflight = { outcome: 'ok', homeId: 'other-home' };
    const details = assertRefusedBeforeReservation(root, { ...options, childPreflight }, 'git-read-preflight');
    assert.deepEqual(details, { outcome: 'ok', cause: 'home-id-mismatch', expected: homeId, observed: 'other-home' });
  }));

test('D39 refuses before reserving a child if the parent permission names a different home', () =>
  withTempTree('recovery-delivery-parent-', (root) => {
    const options = parentRun(root, GRANT);
    const homeId = setParentDelivery(options, () => enabledDelivery('other-home'));
    const childPreflight = { outcome: 'ok', homeId };
    const details = assertRefusedBeforeReservation(root, { ...options, childPreflight }, 'git-read-unusable');
    assert.match(details.message, /delivery home id mismatch/);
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

test('D39 aborts publication if the on-disk binding home differs from successful preflight', () =>
  withTempTree('recovery-delivery-publication-', (root) => {
    const options = parentRun(root, GRANT);
    const homeId = setParentDelivery(options, enabledDelivery);
    const result = reserveRecoveryChild({
      ...options, childPreflight: { outcome: 'ok', homeId }, homeRoot: root,
    });
    assert.equal(result.reserved, false);
    assert.equal(result.reason, 'git-read-publication');
    assert.match(result.details.message, /binding home id mismatch/);
    const childDir = path.join(root, result.details.child);
    assert.equal(json(childDir, 'status.json').state, 'aborted_pre_start');
    assert.equal(fs.existsSync(path.join(childDir, 'worker.json')), false);
    assert.equal(Object.hasOwn(json(options.parentDir, 'status.json'), 'recovery'), false);
  }));
