/** OW-098 D31: bind delivery provenance before either continuation starts. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempTree } from '../temp-tree.mjs';
import { recordDeliveryOrigin, readDeliveryOrigin } from '../../src/home/lib/runner/delivery-origin.mjs';
import { reserveRecoveryChild } from '../../src/home/lib/runner/recovery-launch.mjs';
import { captureRepositoryIdentity, publishRepositoryIdentity } from '../../src/home/lib/runner/repository-identity.mjs';
import { newRunId, publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { publishSendEvidence } from '../../src/home/lib/runner/send-evidence.mjs';
import { THREAD, initRepository, json, parentRun, runGit } from './recovery-fixtures.mjs';
import { failedThread, fixture, launch } from './resume-launch-run.test.mjs';

const ORIGIN = 'delivery-origin.json';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const runIdOf = (dir) => json(dir, RUN_ID_FILE).runId;

function sendBody(runDir) {
  const body = fs.readFileSync(path.join(runDir, 'task.md'));
  const send = { status: 'completed', bytes: body.length, stdinSha256: sha256(body) };
  assert.equal(publishSendEvidence({ runDir, send, taskBodySha256: sha256(body) }).outcome, 'published');
  return sha256(fs.readFileSync(path.join(runDir, 'send-evidence.json')));
}

function recoveryFixture() {
  const root = makeTempTree('delivery-origin-recovery-');
  const repo = initRepository(root, 'repo');
  runGit(repo, 'commit', '--quiet', '--allow-empty', '-m', 'Initial root');
  const options = parentRun(root, '2026-10-16_090000.rid1_parent', repo);
  const parentRunId = newRunId();
  publishRunId(options.parentDir, parentRunId);
  publishRepositoryIdentity(options.parentDir, captureRepositoryIdentity(repo));
  return { root, options, parentRunId };
}

test('recovery publishes the proved origin before the parent pointer', async (t) => {
  const { root, options, parentRunId } = recoveryFixture();
  const digest = sendBody(options.parentDir);
  const parentStatus = path.join(options.parentDir, 'status.json');
  const rename = fs.renameSync;
  const pointer = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === parentStatus) {
      const { recovery } = json(path.dirname(from), path.basename(from));
      const childDir = path.join(root, recovery.child);
      assert.equal(readDeliveryOrigin(childDir).originRunId, parentRunId);
      assert.ok(fs.existsSync(path.join(childDir, 'worker.json')));
    }
    return rename(from, to);
  });
  const result = await reserveRecoveryChild(options);
  assert.equal(result.reserved, true);
  assert.ok(pointer.mock.calls.some(({ arguments: args }) => args[1] === parentStatus));
  assert.deepEqual(readDeliveryOrigin(result.childDir), {
    version: 1, runId: result.childRunId, predecessorRunId: parentRunId, originRunId: parentRunId,
    resumeLinkReason: null, orderId: 'recovery-order', repositoryIdentity: json(result.childDir, 'repository-identity.json'),
    threadId: THREAD, originSendEvidenceSha256: digest,
  });
});

test('recovery still reserves a child when the parent has no send evidence', async () => {
  const { options, parentRunId } = recoveryFixture();
  const result = await reserveRecoveryChild(options);
  assert.equal(result.reserved, true);
  const record = readDeliveryOrigin(result.childDir);
  assert.equal(record.predecessorRunId, parentRunId);
  assert.equal(record.resumeLinkReason, 'not_proven');
  assert.equal(record.originRunId, null);
});

test('recovery refuses a real origin publication conflict before the order or parent pointer', async () => {
  const { options } = recoveryFixture();
  const reservedStatus = fs.readFileSync(path.join(options.parentDir, 'status.json'));
  let childDir;
  const result = await reserveRecoveryChild(options, {
    recordOrigin(input) {
      childDir = input.runDir;
      assert.equal(input.expected.runId, runIdOf(childDir));
      fs.writeFileSync(path.join(childDir, ORIGIN), 'disputed\n', { encoding: 'utf8', flag: 'wx' });
      return recordDeliveryOrigin(input);
    },
  });
  assert.deepEqual(result, { reserved: false, reason: 'delivery-origin-conflict', details: undefined });
  assert.equal(fs.readFileSync(path.join(childDir, ORIGIN), 'utf8'), 'disputed\n');
  assert.equal(fs.existsSync(path.join(childDir, 'worker.json')), false);
  assert.deepEqual(fs.readFileSync(path.join(options.parentDir, 'status.json')), reservedStatus);
});

test('the origin entry point treats identical bytes as an existing publication', async () => {
  const { options } = recoveryFixture();
  const result = await reserveRecoveryChild(options);
  assert.equal(result.reserved, true);
  const { childDir: runDir, childRunId: runId } = result;
  const before = fs.readFileSync(path.join(runDir, ORIGIN));
  const repeated = recordDeliveryOrigin({
    runDir, predecessorDir: options.parentDir,
    expected: { runId, orderId: result.order.order_id, threadId: result.order.resume.thread_id },
  });
  assert.deepEqual(repeated, { ok: true, record: readDeliveryOrigin(runDir), outcome: 'existing' });
  assert.deepEqual(fs.readFileSync(path.join(runDir, ORIGIN)), before);
});

function resumeScope(tree, run, options) {
  return launch(tree, 'scope', { kind: 'resume', run: path.basename(run.dir), reason: 'finish the stopped pass' }, options);
}

test('manual resume publishes the named predecessor UUID and frozen thread', () => {
  const tree = fixture();
  const fresh = launch(tree, 'scope');
  failedThread(tree, fresh, THREAD);
  const resumed = resumeScope(tree, fresh);
  const record = readDeliveryOrigin(resumed.dir);
  assert.equal(record.runId, runIdOf(resumed.dir));
  assert.equal(record.predecessorRunId, runIdOf(fresh.dir));
  assert.equal(record.threadId, THREAD);
  assert.equal(record.threadId, resumed.worker.args[2]);
});

test('manual resume C inherits the fresh delivery A through its immediate predecessor B', () => {
  const tree = fixture();
  runGit(tree.repo, 'init', '--quiet', '--initial-branch=main');
  runGit(tree.repo, 'commit', '--quiet', '--allow-empty', '-m', 'Initial root');
  const fresh = launch(tree, 'scope');
  failedThread(tree, fresh, THREAD);
  const digest = sendBody(fresh.dir);
  const firstResume = resumeScope(tree, fresh);
  failedThread(tree, firstResume, THREAD);
  const secondResume = resumeScope(tree, firstResume);
  const record = readDeliveryOrigin(secondResume.dir);
  assert.equal(record.predecessorRunId, runIdOf(firstResume.dir));
  assert.equal(record.originRunId, runIdOf(fresh.dir));
  assert.equal(record.originSendEvidenceSha256, digest);
});

test('manual resume refuses conflicting bytes with an owned diagnostic before spawning a worker', () => {
  const tree = fixture();
  const fresh = launch(tree, 'scope');
  failedThread(tree, fresh, THREAD);
  const output = resumeScope(tree, fresh, { originConflict: true, expectedStatus: 1 });
  const dir = output.stdout.match(/^RUN=(.+) order-id=/m)?.[1];
  assert.ok(dir, output.stdout);
  assert.match(output.stdout + output.stderr, /Conflicting delivery-origin\.json.*Codex was not started\./);
  assert.equal(fs.readFileSync(path.join(dir, ORIGIN), 'utf8'), 'disputed\n');
  assert.equal(fs.existsSync(path.join(dir, 'worker.json')), false);
});
