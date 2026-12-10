/** Guards both OW-098 D28 denials while the Darwin attempt target resolves. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import {
  attemptLockTarget, directoryDigest, kernelLockAddress, kernelLockStrategy,
} from '../../src/home/lib/kernel-lock.mjs';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { writeStatus } from '../../src/home/lib/meta/run-state.mjs';
import { acquireAttemptGate, tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { REPOSITORY_IDENTITY_FILE } from '../../src/home/lib/runner/repository-identity.mjs';
import { isRunId, markRunDirPath, newRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { registerAttempt, registerRunAttempt } from '../../src/home/lib/runner/run-registration.mjs';
import { withTempTree } from '../temp-tree.mjs';

const platform = 'darwin';
const registeredAt = '2026-12-09T16:08:00.000Z';
const statusFile = 'status.json';
const contended = () => Object.assign(new Error('lock in use'), { code: 'EAGAIN' });

function registrationInput(root) {
  const runDir = markRunDirPath(path.join(root, '2026-12-09_160800_fixture'));
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(runDir);
  fs.mkdirSync(repoRoot);
  return {
    runDir, repoRoot, platform, now: () => new Date(registeredAt),
    status: { state: 'running', repo: repoRoot, agent: 'codex-build' },
    registration: {
      orderId: 'fixture', phase: null, agent: 'codex-build', requestedModel: null, requestedModelSource: 'codex default',
    },
    owner: { pid: process.pid, processStartedAt: Date.parse(registeredAt) },
  };
}

function snapshot(runDir) {
  return fs.readdirSync(runDir).sort().map((file) => [file, fs.readFileSync(path.join(runDir, file))]);
}

function markedRun(root) {
  const input = registrationInput(root);
  const { runDir } = input;
  const { runId } = registerRunAttempt(input);
  const repositoryIdentity = readJsonFileSync(path.join(runDir, REPOSITORY_IDENTITY_FILE));
  writeStatus(runDir, { [SETTLEMENT_GENERATION_STATUS_KEY]: 1 });
  fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes({
    ...input.registration, version: 1, runId, settlementGeneration: 1, registeredAt, repositoryIdentity,
  }));
  fs.writeFileSync(path.join(runDir, ATTEMPT_OWNER_FILE), attemptOwnerBytes({
    version: 1, runId, generation: 1, owner: { ...input.owner, role: 'launcher' }, handoff: null, updatedAt: registeredAt,
  }));
  return { runDir, runId };
}

test('D28 Darwin registration stays unmarked even with a resolved file target', () =>
  withTempTree('darwin-registration-', async (root) => {
    const input = registrationInput(root);
    const { runDir, status } = input;
    assert.equal(attemptLockTarget(runDir, directoryDigest(runDir), platform).strategy, 'file');
    const result = await registerAttempt({
      ...input, marking: true,
      link: () => assert.fail('D28 must deny Darwin before the hard-link probe'),
      afterStep: (step) => assert.fail(`D28 must deny Darwin before marked step ${step}`),
    });

    assert.ok(isRunId(result.runId));
    assert.deepEqual(result, { runId: result.runId, marked: false, reason: 'unsupported-platform' });
    assert.deepEqual(fs.readdirSync(runDir).sort(), [REPOSITORY_IDENTITY_FILE, RUN_ID_FILE, statusFile].sort());
    assert.deepEqual(readJsonFileSync(path.join(runDir, statusFile)), { ...status, repository_identity_expected: true });
    assert.deepEqual(readJsonFileSync(path.join(runDir, RUN_ID_FILE)), { version: 1, runId: result.runId });
  }));

for (const request of [acquireAttemptGate, tryAttemptGate]) {
  test(`D28 ${request.name} denies Darwin before opening a file on a marked run`, () =>
    withTempTree('darwin-marked-gate-', async (root) => {
      const { runDir, runId } = markedRun(root);
      const target = attemptLockTarget(runDir, directoryDigest(runDir, { suffix: runId }), platform);
      const before = snapshot(runDir);
      let opens = 0;
      const { release, ...status } = await request({
        runDir, runId, role: 'closer', platform, timing: { waitMs: 0 },
        fileLock: { open() { opens += 1; throw contended(); } },
      });

      assert.equal(opens, 0, 'D28 must deny Darwin before opening the lock file');
      assert.deepEqual(status, { gated: false, unsupported: true });
      assert.equal(await release(), undefined);
      assert.equal(fs.existsSync(target.path), false);
      assert.deepEqual(snapshot(runDir), before);
    }));
}

test('an injected Darwin admission acquires and releases the resolved file lock', () =>
  withTempTree('darwin-file-gate-', async (runDir) => {
    const runId = newRunId();
    const target = attemptLockTarget(runDir, directoryDigest(runDir, { suffix: runId }), platform);
    const opened = [];
    const closed = [];
    const descriptor = 42;
    const { release, ...status } = await acquireAttemptGate({
      runDir, runId, role: 'worker', platform, isVerifiedPlatform: (candidate) => candidate === platform,
      fileLock: {
        open(lockPath) {
          opened.push(lockPath);
          if (opened.length === 2) throw contended();
          return descriptor;
        },
        close: (fd) => closed.push(fd),
      },
    });

    assert.deepEqual(status, { gated: true, runDir, runId });
    assert.deepEqual(opened, [target.path, target.path]);
    assert.deepEqual(closed, []);
    await release();
    await release();
    assert.deepEqual(closed, [descriptor]);
  }));

test('an injected Darwin admission tries once or waits only within the configured budget', (t) =>
  withTempTree('darwin-file-busy-', async (runDir) => {
    const runId = newRunId();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const attempts = [];
    const options = {
      runDir, runId, role: 'closer', platform, isVerifiedPlatform: (candidate) => candidate === platform,
      timing: { waitMs: 25, retryMs: 10 },
      fileLock: { open() { attempts.push(Date.now()); throw contended(); } },
    };

    assert.deepEqual(await tryAttemptGate(options), { gated: false, busy: true });
    assert.deepEqual(attempts, [0]);

    attempts.length = 0;
    const pending = acquireAttemptGate(options);
    assert.deepEqual(attempts, [0]);
    for (const delay of [10, 10, 5]) {
      t.mock.timers.tick(delay);
      await Promise.resolve();
    }
    assert.deepEqual(attempts, [0, 10, 20, 25]);
    assert.deepEqual(await pending, { gated: false, busy: true, holder: null });
  }));

test('D28 leaves the Darwin lifecycle, order claim and rules-dir kernel selectors unsupported', () => {
  assert.equal(kernelLockStrategy(platform), null);
  for (const purpose of ['lifecycle', 'order', 'rules-dir']) {
    assert.equal(kernelLockAddress(purpose, 'abcd', platform), null, purpose);
  }
});
