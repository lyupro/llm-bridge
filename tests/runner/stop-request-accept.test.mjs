/** OW-098 D24 allows only the active owning worker to accept a request and releases the gate before notification. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ATTEMPT_OWNER_FILE } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { stopRequestBytes, stopRequestFile } from '../../src/home/lib/meta/run-stop-request.mjs';
import { writeStatus } from '../../src/home/lib/meta/run-state.mjs';
import { acquireAttemptGate, tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { acceptAttemptHandoff, issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { recordSettlementClose } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { publishSettlementIntent } from '../../src/home/lib/runner/settlement-intent.mjs';
import { createStopObservation } from '../../src/home/lib/runner/stop-record.mjs';
import { acceptStopRequest, publishStopRequest } from '../../src/home/lib/runner/stop-request.mjs';
import { createStopRequestPoller } from '../../src/home/lib/runner/stop-request-poll.mjs';
import { buildAcceptedStopIntent } from '../../src/home/lib/runner/worker-accepted-stop.mjs';
import { NO_RECOVERY } from '../../src/home/lib/runner/worker-terminal.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const requestId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const requestedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:00.100Z';
const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), data, 'utf8');

// Match the worker-terminal fixture's marked run, registration, and real launcher-to-worker handoff.
function withWorkerFixture(work, { launcher = false } = {}) {
  return withTempTree('stop-request-accept-', async (root) => {
    const runDir = path.join(root, 'project', '2026-12-05_193500.rid1_parent');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    writeStatus(runDir, { state: 'running', started_at: requestedAt, settlement_generation: 1 });
    write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
      version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g7f4',
      agent: 'codex-scout', registeredAt: requestedAt, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }));
    const handoff = await issueAttemptHandoff({ runDir, runId });
    assert.equal(handoff.issued, true);
    let credential = handoff.credential;
    if (!launcher) {
      const admission = await acceptAttemptHandoff({ runDir, runId, token: handoff.token });
      assert.equal(admission.accepted, true);
      credential = admission.credential;
    }
    return work({ runDir, credential, observation: createStopObservation(), isChildActive: () => true });
  });
}

async function withGate(input, work) {
  const { runDir, credential: { role } } = input;
  const gate = await acquireAttemptGate({ runDir, runId, role });
  assert.equal(gate.gated, true);
  try {
    return await work(gate);
  } finally {
    await gate.release();
  }
}

function publish(input, gate) {
  const { runDir, credential: { generation: ownerGeneration } } = input;
  return publishStopRequest(runDir, gate, { ownerGeneration, requestId, requestedAt }).record;
}

function snapshot(runDir) {
  return fs.readdirSync(runDir).map((name) => {
    const file = path.join(runDir, name);
    return [name, fs.statSync(file).mtimeMs, fs.readFileSync(file)];
  });
}

test('acceptance claims the addressed request under a held gate without writing', () => withWorkerFixture((input) =>
  withGate(input, (gate) => {
    publish(input, gate);
    const before = snapshot(input.runDir);
    const beforeAcceptance = Date.now();
    const result = acceptStopRequest(input.runDir, gate, input);
    assert.ok(Date.parse(result.acceptedAt) >= beforeAcceptance);
    assert.ok(Date.parse(result.acceptedAt) <= Date.now());
    assert.deepEqual(result, { accepted: true, requestId, acceptedAt: new Date(result.acceptedAt).toISOString() });
    assert.equal(input.observation.snapshot(false, 0).trigger, 'operator-request');
    assert.deepEqual(snapshot(input.runDir), before);
  })));

test('acceptance requires the held gate for this run', () => withWorkerFixture((input) =>
  withGate(input, (gate) => {
    publish(input, gate);
    for (const invalidGate of [null, { ...gate, runDir: path.dirname(input.runDir) }]) {
      assert.throws(() => acceptStopRequest(input.runDir, invalidGate, input), { code: 'EATTEMPTGATE' });
    }
    assert.equal(input.observation.snapshot(false, 0).trigger, null);
  })));

test('acceptance refuses an absent request', () => withWorkerFixture((input) =>
  withGate(input, (gate) => {
    assert.deepEqual(acceptStopRequest(input.runDir, gate, input), { accepted: false, reason: 'absent' });
    assert.equal(input.observation.snapshot(false, 0).trigger, null);
  })));

const verdict = { meta: { status: 'FAIL', finished_at: finishedAt }, reply: null };
const operatorStop = { requestId, acceptedAt: requestedAt, kill: { method: 'signal', status: null, error: null },
  childExit: { code: null, signal: 'SIGKILL', observedAt: finishedAt } };

for (const [label, reason, arrange, options] of [
  ['invalid request bytes', 'request-invalid', ({ runDir, credential }) =>
    write(runDir, stopRequestFile(credential.generation), '{broken')],
  ['request run ID mismatch', 'request-run-id-mismatch', ({ runDir }, _gate, record) =>
    write(runDir, stopRequestFile(record.ownerGeneration), stopRequestBytes({ ...record, runId: requestId }))],
  ['request generation mismatch', 'request-invalid', ({ runDir }, _gate, record) =>
    write(runDir, stopRequestFile(record.ownerGeneration), stopRequestBytes({ ...record, ownerGeneration: 1 }))],
  ['credential run ID mismatch', 'run-id-mismatch', (input) => {
    input.credential = { ...input.credential, runId: requestId };
  }],
  ['stale owner generation', 'owner-mismatch', (input, _gate, record) => {
    write(input.runDir, stopRequestFile(1), stopRequestBytes({ ...record, ownerGeneration: 1 }));
    input.credential = { ...input.credential, generation: 1 };
  }],
  ['owner identity mismatch', 'owner-mismatch', (input) => {
    input.credential = { ...input.credential, processStartedAt: input.credential.processStartedAt + 1 };
  }],
  ['handoff mismatch', 'handoff-mismatch', (input) => {
    input.credential = { ...input.credential, handoffToken: requestId };
  }],
  ['unreadable owner evidence', 'evidence-unreadable', ({ runDir }) => write(runDir, ATTEMPT_OWNER_FILE, '')],
  ['existing settlement intent', 'intent-present', ({ runDir, credential }, gate) =>
    publishSettlementIntent(runDir, gate, buildAcceptedStopIntent({
      credential, operatorStop, stopFields: {}, verdict, recoveryDecision: NO_RECOVERY,
    }))],
  ['existing settlement close', 'close-present', ({ runDir }) => recordSettlementClose(runDir, {
    finishedAt, endCause: null, recoveryDecision: NO_RECOVERY, reply: null,
  })],
  ['existing verdict entry', 'verdict-present', ({ runDir }) => write(runDir, 'meta.json', '')],
  ['dangling verdict entry', 'verdict-present', ({ runDir }) => {
    const file = path.join(runDir, 'meta.json');
    fs.symlinkSync(path.join(runDir, 'missing-verdict'), file, process.platform === 'win32' ? 'junction' : 'file');
    assert.equal(fs.existsSync(file), false);
  }],
  ['matched launcher', 'not-worker', () => {}, { launcher: true }],
  ['inactive child', 'child-inactive', (input) => { input.isChildActive = () => false; }],
  ['prior trigger', 'trigger-already-observed', ({ observation }) => { observation.observe('deadline'); }],
]) {
  test(`acceptance refuses ${label}`, () => withWorkerFixture((input) => withGate(input, async (gate) => {
    const record = publish(input, gate);
    await arrange(input, gate, record);
    assert.deepEqual(acceptStopRequest(input.runDir, gate, input), { accepted: false, reason });
    assert.equal(input.observation.snapshot(false, 0).trigger, label === 'prior trigger' ? 'deadline' : null);
  }), options));
}

test('acceptance refuses when lstat cannot establish that the verdict is absent', (t) => withWorkerFixture((input) =>
  withGate(input, (gate) => {
    publish(input, gate);
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (file, options) => {
      if (file === path.join(input.runDir, 'meta.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return lstat(file, options);
    });
    assert.deepEqual(acceptStopRequest(input.runDir, gate, input), { accepted: false, reason: 'verdict-unreadable' });
    assert.equal(input.observation.snapshot(false, 0).trigger, null);
  })));

test('a tick with no request never tries the gate', () => withWorkerFixture(async (input) => {
  const paths = [];
  const poller = createStopRequestPoller({ ...input, onAccepted: () => assert.fail('unexpected acceptance'), deps: {
    lstatSync(file, options) {
      paths.push(file);
      return fs.lstatSync(file, options);
    },
    tryAttemptGate: () => assert.fail('unexpected gate attempt'),
  } });
  poller.tick();
  await poller.drain();
  assert.deepEqual(paths, [path.join(input.runDir, stopRequestFile(input.credential.generation))]);
  assert.equal(poller.lastError, null);
}));

test('a busy gate is tried once per tick and notification follows release exactly once', () =>
  withWorkerFixture(async (input) => {
    const notifications = [];
    let attempts = 0;
    const poller = createStopRequestPoller({ ...input,
      async onAccepted(facts) {
        const gate = await tryAttemptGate({ runDir: input.runDir, runId, role: 'worker' });
        assert.equal(gate.gated, true);
        await gate.release();
        notifications.push(facts);
      },
      deps: { tryAttemptGate(options) { attempts++; return tryAttemptGate(options); } },
    });
    await withGate(input, async (gate) => {
      publish(input, gate);
      poller.tick();
      await poller.drain();
      assert.equal(attempts, 1);
      assert.deepEqual(notifications, []);
    });
    poller.tick();
    await poller.drain();
    poller.tick();
    await poller.drain();
    assert.equal(attempts, 2);
    assert.equal(poller.lastError, null);
    assert.deepEqual(notifications, [{ requestId, acceptedAt: input.observation.snapshot(false, 0).stopped_at }]);
  }));

test('drain waits through acquisition, release, and notification with one attempt in flight', () =>
  withWorkerFixture((input) => withGate(input, async (gate) => {
    publish(input, gate);
    const acquisition = Promise.withResolvers();
    const releasing = Promise.withResolvers();
    const release = Promise.withResolvers();
    const notifying = Promise.withResolvers();
    const notification = Promise.withResolvers();
    let attempts = 0;
    const poller = createStopRequestPoller({ ...input, deps: {
      tryAttemptGate() { attempts++; return acquisition.promise; },
    }, onAccepted() { notifying.resolve(); return notification.promise; } });

    poller.tick();
    poller.tick();
    let drained = false;
    const drainedPromise = poller.drain().then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(attempts, 1);
    assert.equal(drained, false);
    acquisition.resolve({ ...gate, async release() {
      releasing.resolve();
      await release.promise;
      await gate.release();
    } });
    await releasing.promise;
    assert.equal(drained, false);
    release.resolve();
    await notifying.promise;
    assert.equal(drained, false);
    notification.resolve();
    await drainedPromise;
    assert.equal(drained, true);
  })));

test('stop cancels an outstanding acquisition and releases any gate it receives', () =>
  withWorkerFixture((input) => withGate(input, async (gate) => {
    publish(input, gate);
    const acquisition = Promise.withResolvers();
    let attempts = 0;
    let released = false;
    const poller = createStopRequestPoller({ ...input, deps: {
      tryAttemptGate() { attempts++; return acquisition.promise; },
    }, onAccepted: () => assert.fail('unexpected acceptance') });
    poller.tick();
    await Promise.resolve();
    poller.stop();
    acquisition.resolve({ ...gate, async release() { await gate.release(); released = true; } });
    await poller.drain();
    poller.tick();
    await poller.drain();
    assert.equal(attempts, 1);
    assert.equal(released, true);
    assert.equal(poller.lastError, null);
    assert.equal(input.observation.snapshot(false, 0).trigger, null);
  })));

test('an unmarked pass does no polling or disk access', async () => {
  const fail = () => assert.fail('unexpected activity for an unmarked pass');
  const poller = createStopRequestPoller({ deps: { lstatSync: fail, tryAttemptGate: fail }, onAccepted: fail });
  poller.tick();
  await poller.drain();
  poller.stop();
  poller.tick();
  await poller.drain();
  assert.equal(poller.lastError, null);
});

test('a throw during acceptance releases the gate and a later tick can accept', () =>
  withWorkerFixture(async (input) => {
    await withGate(input, (gate) => publish(input, gate));
    const failure = new Error('child state unavailable');
    let checkCount = 0;
    let notifications = 0;
    const poller = createStopRequestPoller({ ...input,
      isChildActive() {
        if (++checkCount === 1) throw failure;
        return true;
      },
      onAccepted() { notifications++; },
    });
    assert.doesNotThrow(() => poller.tick());
    await poller.drain();
    assert.equal(poller.lastError, failure);
    assert.equal(input.observation.snapshot(false, 0).trigger, null);
    poller.tick();
    await poller.drain();
    assert.equal(checkCount, 2);
    assert.equal(notifications, 1);
  }));
