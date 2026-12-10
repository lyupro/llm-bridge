/** D27a exercises conditional recovery after reservation in a real detached worker. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { isRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { readJson, runRecoveryScenario } from './recovery-subprocess-fixtures.mjs';

const SCENARIO = { settlementMarking: false };
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');

function assertFailedParent({ parentDir, launcherPid, announcedWorkerPid, workerExit, attempts, probes, thread }) {
  const status = readJson(parentDir, 'status.json');
  const meta = readJson(parentDir, 'meta.json');
  assert.ok(Number.isInteger(launcherPid) && launcherPid > 0);
  assert.equal(status.launcher_pid, launcherPid);
  assert.notEqual(workerExit.pid, launcherPid);
  assert.equal(workerExit.pid, announcedWorkerPid);
  assert.equal(status.runner_pid, workerExit.pid);
  assert.equal(attempts[0].workerPid, workerExit.pid);
  assert.equal(attempts[0].runDir, parentDir);
  assert.equal(attempts[0].argv[0], 'exec');
  assert.ok(!attempts[0].argv.includes('resume'));
  assert.deepEqual(probes.slice(0, 2), [['--version'], ['login', 'status']]);
  if (['win32', 'linux'].includes(process.platform)) {
    assert.equal(probes.length, 3);
    assert.ok(probes[2].includes('llm-bridge-sandbox-ok'));
  }
  assert.equal(status.state, 'finished');
  assert.equal(meta.status, 'FAIL', meta.reason);
  assert.equal(meta.exit, 23);
  assert.equal(meta.session_id, thread);
  assert.equal(meta.stop.session.state, 'observed', meta.stop.session.reason);
  assert.equal(meta.continuation_eligibility.automatic.allowed, false);
  assert.match(read(parentDir, 'reply.txt'), /^FAIL — /);
  return status;
}

function attemptFolders(parentDir) {
  return fs.readdirSync(path.dirname(parentDir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}_\d{6}/.test(entry.name))
    .map((entry) => entry.name).sort();
}

test('stock eligibility leaves the failed parent as the only attempt', async () => {
  const run = await runRecoveryScenario({ ...SCENARIO, injectEligibility: false });
  const status = assertFailedParent(run);
  assert.equal(Object.hasOwn(status, 'recovery'), false, 'Stock eligibility must leave no recovery pointer');
  assert.equal(Object.hasOwn(status, 'recovery_refused'), false);
  assert.deepEqual(attemptFolders(run.parentDir), [path.basename(run.parentDir)]);
  assert.equal(run.attempts.length, 1);
  assert.equal(run.workerExit.code, EXIT.FAIL);
});

test('the same worker resumes the failed arbiter thread and closes the unmarked child', async () => {
  const run = await runRecoveryScenario({ ...SCENARIO, injectEligibility: true });
  const { parentDir, attempts, thread, workerExit } = run;
  const status = assertFailedParent(run);
  assert.equal(status.recovery?.automatic, true, JSON.stringify(status.recovery_refused ?? 'Missing recovery pointer'));
  const childName = status.recovery.child;
  const parentName = path.basename(parentDir);
  assert.notEqual(childName, parentName);
  assert.deepEqual(attemptFolders(parentDir), [parentName, childName].sort());
  const childDir = path.join(path.dirname(parentDir), childName);
  const childStatus = readJson(childDir, 'status.json');
  const childMeta = readJson(childDir, 'meta.json');
  const parentId = readJson(parentDir, RUN_ID_FILE).runId;
  const childId = readJson(childDir, RUN_ID_FILE).runId;
  assert.ok(isRunId(parentId));
  assert.ok(isRunId(childId));
  assert.notEqual(parentId, childId);
  assert.equal(status.recovery.child_run_id, childId);
  assert.equal(childStatus.resumed_from, parentName);
  assert.equal(childStatus.runner_pid, workerExit.pid);
  assert.equal(childStatus.state, 'finished');
  assert.equal(childStatus.status, 'OK', childMeta.reason);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1].argv.slice(0, 3), ['exec', 'resume', thread]);
  assert.equal(attempts[1].workerPid, workerExit.pid);
  assert.equal(attempts[1].runDir, childDir);
  assert.equal(childMeta.session_id, thread);
  assert.equal(childMeta.status, 'OK', childMeta.reason);
  assert.equal(childMeta.exit, 0);
  assert.equal(childMeta.result_ok, true);
  assert.match(read(childDir, 'reply.txt'), /^OK — recommend/);
  assert.equal(workerExit.code, EXIT.OK);
  for (const file of ['run-registration.json', 'attempt-owner.json']) {
    assert.equal(fs.lstatSync(path.join(childDir, file), { throwIfNoEntry: false }), undefined, file);
  }
  assert.equal(Object.hasOwn(childStatus, 'settlement_generation'), false);
});
