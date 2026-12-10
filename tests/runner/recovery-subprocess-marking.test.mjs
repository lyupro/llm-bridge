/** D27b guards the marking switch reread across real recovery attempts. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ATTEMPT_OWNER_FILE } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { attemptGateAddress } from '../../src/home/lib/runner/attempt-gate.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { isRunId, newRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { settlementCapability } from '../../src/home/lib/runner/settlement-capability.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { readJson, runRecoveryScenario } from './recovery-subprocess-fixtures.mjs';

const read = (dir, file) => fs.readFileSync(path.join(dir, file));

function markingSupported(t, root) {
  if (attemptGateAddress(root, newRunId()) === null) {
    t.skip(`The attempt gate has no address on ${process.platform}`);
    return false;
  }
  const capability = settlementCapability({ runDir: root, platform: process.platform });
  if (!capability.supported) t.skip(`The test volume cannot mark attempts (${capability.reason})`);
  return capability.supported;
}

function assertUnmarked(dir) {
  for (const file of [RUN_REGISTRATION_FILE, ATTEMPT_OWNER_FILE]) {
    assert.equal(fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false }), undefined, file);
  }
  assert.equal(Object.hasOwn(readJson(dir, 'status.json'), 'settlement_generation'), false);
}

function assertMarked(dir, runId) {
  const registration = readJson(dir, RUN_REGISTRATION_FILE);
  const owner = readJson(dir, ATTEMPT_OWNER_FILE);
  assert.equal(registration.runId, runId);
  assert.equal(registration.settlementGeneration, 1);
  assert.equal(readJson(dir, 'status.json').settlement_generation, 1);
  assert.equal(owner.runId, runId);
  assert.equal(owner.owner.role, 'worker');
  return owner.owner.pid;
}

function assertRecovered({ parentDir, attempts, thread, workerExit, launcherPid, announcedWorkerPid }) {
  const parentStatus = readJson(parentDir, 'status.json');
  const parentMeta = readJson(parentDir, 'meta.json');
  assert.equal(parentMeta.status, 'FAIL', parentMeta.reason);
  assert.equal(parentMeta.exit, 23);
  assert.equal(parentMeta.continuation_eligibility.automatic.allowed, false);
  assert.match(read(parentDir, 'reply.txt').toString('utf8'), /^FAIL — /);
  const { recovery } = parentStatus;
  assert.equal(recovery?.automatic, true, JSON.stringify(parentStatus.recovery_refused ?? 'Missing recovery pointer'));
  const parentName = path.basename(parentDir);
  assert.notEqual(recovery.child, parentName);
  const childDir = path.join(path.dirname(parentDir), recovery.child);
  const parentRunId = readJson(parentDir, RUN_ID_FILE).runId;
  const childRunId = readJson(childDir, RUN_ID_FILE).runId;
  assert.ok(isRunId(parentRunId));
  assert.ok(isRunId(childRunId));
  assert.notEqual(childRunId, parentRunId);
  assert.equal(recovery.child_run_id, childRunId);

  // D27 pre-mortem 3: a published pointer alone says nothing about admission or completion.
  const childStatus = readJson(childDir, 'status.json');
  assert.equal(childStatus.resumed_from, parentName);
  assert.equal(childStatus.state, 'finished');
  assert.equal(childStatus.status, 'OK');
  assert.match(read(childDir, 'reply.txt').toString('utf8'), /^OK — recommend/);
  assert.equal(workerExit.code, EXIT.OK);
  assert.notEqual(workerExit.pid, launcherPid);
  assert.equal(workerExit.pid, announcedWorkerPid);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].runDir, parentDir);
  assert.equal(attempts[0].workerPid, workerExit.pid);
  assert.equal(attempts[1].runDir, childDir);
  assert.equal(attempts[1].workerPid, workerExit.pid);
  assert.deepEqual(attempts[1].argv.slice(0, 3), ['exec', 'resume', thread]);
  return { childDir, childRunId };
}

test('D27b off to on marks and settles the linked recovery child', (t) =>
  withTempTree('recovery-marking-volume-', async (root) => {
    if (!markingSupported(t, root)) return;
    let frozenEnv;
    const run = await runRecoveryScenario({
      injectEligibility: true,
      settlementMarking: false,
      afterParentReady({ parentDir, setSettlementMarking }) {
        assert.ok(isRunId(readJson(parentDir, RUN_ID_FILE).runId));
        assertUnmarked(parentDir);
        frozenEnv = read(parentDir, 'env.json');
        setSettlementMarking(true);
      },
    });
    const { childDir, childRunId } = assertRecovered(run);
    assert.equal(assertMarked(childDir, childRunId), run.workerExit.pid);
    assert.deepEqual(read(childDir, SETTLEMENT_FILE), read(childDir, SETTLEMENT_SEAL_FILE));
    assert.deepEqual(read(run.parentDir, 'env.json'), frozenEnv);
    assert.deepEqual(read(childDir, 'env.json'), frozenEnv);
  }));

test('D27b on to off closes the marked parent and leaves the linked recovery child unmarked', (t) =>
  withTempTree('recovery-marking-volume-', async (root) => {
    if (!markingSupported(t, root)) return;
    const parentRecords = [RUN_REGISTRATION_FILE, ATTEMPT_OWNER_FILE];
    let beforeFlip;
    const run = await runRecoveryScenario({
      injectEligibility: true,
      settlementMarking: true,
      afterParentReady({ parentDir, setSettlementMarking }) {
        assertMarked(parentDir, readJson(parentDir, RUN_ID_FILE).runId);
        beforeFlip = parentRecords.map((file) => read(parentDir, file));
        setSettlementMarking(false);
      },
    });
    const { parentDir } = run;
    const { childDir, childRunId } = assertRecovered(run);
    assertUnmarked(childDir);
    assert.equal(readJson(parentDir, 'status.json').settlement_generation, 1);
    assert.deepEqual(parentRecords.map((file) => read(parentDir, file)), beforeFlip);
    // The failed marked verdict took the injected eligibility path and settled as the parent.
    const settlement = readJson(parentDir, SETTLEMENT_FILE);
    assert.equal(settlement.runId, readJson(parentDir, RUN_ID_FILE).runId);
    assert.equal(settlement.outcome, 'FAIL');
    assert.deepEqual(settlement.recoveryDecision, { disposition: 'reserved', childRunId, reason: null });
  }));
