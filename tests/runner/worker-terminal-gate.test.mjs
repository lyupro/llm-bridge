import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { publishReadOnlyReport } from '../../src/home/lib/meta/report-publication.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { writeStatus } from '../../src/home/lib/meta/run-state.mjs';
import { acquireTerminalAuthority } from '../../src/home/lib/runner/attempt-authority.mjs';
import { acquireAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { closeWorkerAttempt } from '../../src/home/lib/runner/run-attempt-close.mjs';
import { setRun, setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { admitWorker } from '../../src/home/lib/runner/worker-admission.mjs';
import { worker } from '../../src/home/lib/runner/worker.mjs';
import { AGENTS, exitCodeFor, prepareVerdict, publishVerdict } from '../../src/home/lib/write-meta.mjs';
import { withTempTree } from '../temp-tree.mjs';

const parentId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const childId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const finishedAt = '2026-12-05T19:35:00.000Z';
const stopKeys = ['stopped_on_deadline', 'elapsed_ms', 'stdio_drained', 'stop'];
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const json = (dir, name) => JSON.parse(read(dir, name));
const exists = (dir, name) => fs.existsSync(path.join(dir, name));
const write = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text, 'utf8');
const writeJson = (dir, name, value) => write(dir, name, `${JSON.stringify(value)}\n`);

function assertUnpublished(dir) {
  const status = json(dir, 'status.json');
  assert.equal(status.state, 'running');
  for (const key of stopKeys) assert.equal(Object.hasOwn(status, key), false, key);
  for (const file of ['report.md', 'meta.json', 'reply.txt', SETTLEMENT_CLOSE_FILE]) {
    assert.equal(exists(dir, file), false, file);
  }
}

function assertStopFields(fields) {
  assert.deepEqual(Object.keys(fields), stopKeys);
  assert.equal(fields.stopped_on_deadline, false);
  assert.equal(fields.elapsed_ms, 17);
  assert.equal(fields.stdio_drained, true);
  assert.equal(fields.stop.trigger, 'exit');
  assert.equal(fields.stop.stopped_at, finishedAt);
}

function withWorkerFixture(work, { marked = true, childMarked = true, eligible = false,
  denial, childDenial, recoveryRefusal, publishError, agent = 'codex-scout' } = {}) {
  return withTempTree('worker-terminal-gate-', async (root) => {
    const parentDir = path.join(root, '2026-12-05_193500.rid1_parent');
    const childDir = path.join(root, '2026-12-05_193501.rid1_child');
    const cfg = { agent, repo: root, args: ['exec'], budget_minutes: 1, order_id: 'OW-098' };
    const order = { ...cfg, order_id: 'OW-098-child' };
    const parentCredential = { runId: parentId };
    const childCredential = { runId: childId };
    const role = (dir) => dir === parentDir ? 'parent' : 'child';
    const isMarked = (dir) => dir === parentDir ? marked : childMarked;
    const calls = [];
    const exits = [];
    const stopByDir = new Map();
    let held = null;

    function setup(dir, workerCfg) {
      fs.mkdirSync(dir);
      writeJson(dir, 'worker.json', workerCfg);
      writeStatus(dir, { state: 'running', repo: workerCfg.repo });
      write(dir, 'task.md', 'fixture task\n');
      writeJson(dir, AGENTS[workerCfg.agent].result, { report_markdown: `${role(dir)} report` });
    }

    const verdictOf = (dir) => dir === parentDir && eligible ? 'LIMIT' : 'OK';

    function publish(dir) {
      const meta = { status: verdictOf(dir), finished_at: finishedAt,
        reason: 'fixture verdict', continuation_eligibility: { automatic: { allowed: eligible } } };
      if (agent === 'codex-scout' && meta.status === 'OK') {
        assert.equal(exists(dir, 'report.md'), false);
        const publication = publishReadOnlyReport({ runDir: dir, agent, result: json(dir, AGENTS[agent].result) });
        assert.equal(publication.ok, true);
        meta.report_sha256 = publication.sha256;
      }
      assert.equal(read(dir, 'report.md'), `${role(dir)} report\n`);
      writeJson(dir, 'meta.json', meta);
      writeStatus(dir, { state: 'finished', status: meta.status, finished_at: finishedAt });
      return { meta, reply: `${role(dir)} reply` };
    }

    setup(parentDir, cfg);
    const deps = {
      async admitWorker({ runDir }) {
        calls.push(`admit:${role(runDir)}`);
        return isMarked(runDir)
          ? { admitted: true, credential: runDir === parentDir ? parentCredential : childCredential }
          : { admitted: true };
      },
      async runCodex(_args, _task, eventsPath) {
        calls.push(`run:${role(path.dirname(eventsPath))}`);
        return { exit: 0, stoppedOnDeadline: false, elapsedMs: 17, stdioDrained: true,
          stop: { trigger: 'exit', stopped_at: finishedAt } };
      },
      async prepareVerdict(dir, preparedAgent, exit, { stopFields }) {
        calls.push(`prepare:${role(dir)}`);
        assert.equal(held, null);
        assert.equal(preparedAgent, agent);
        assert.equal(exit, 0);
        assertUnpublished(dir);
        assertStopFields(stopFields);
        stopByDir.set(dir, stopFields);
        return { dir, status: verdictOf(dir) };
      },
      async acquireTerminalAuthority({ runDir, credential }) {
        calls.push(`acquire:${role(runDir)}`);
        assert.equal(held, null);
        assert.equal(credential, runDir === parentDir ? parentCredential : childCredential);
        assertUnpublished(runDir);
        const reason = runDir === parentDir ? denial : childDenial;
        if (reason) return { authorized: false, reason };
        const gate = { runDir };
        held = gate;
        return { authorized: true, gate, async release() {
          assert.equal(held, gate);
          await Promise.resolve();
          held = null;
          calls.push(`release:${role(runDir)}`);
        } };
      },
      publishVerdict({ dir }, { gate }) {
        calls.push(`publish:${role(dir)}`);
        assert.equal(gate, held);
        assert.equal(gate.runDir, dir);
        const status = json(dir, 'status.json');
        const written = Object.fromEntries(stopKeys.map((key) => [key, status[key]]));
        assert.deepEqual(written, JSON.parse(JSON.stringify(stopByDir.get(dir))));
        if (publishError) throw publishError;
        return publish(dir);
      },
      collect(dir, collectedAgent, exit, { writeUnattestedScoutReport }) {
        calls.push(`collect:${role(dir)}`);
        assert.equal(collectedAgent, agent);
        assert.equal(exit, 0);
        assert.equal(held, null);
        assert.equal(json(dir, 'status.json').elapsed_ms, 17);
        if (agent === 'codex-scout' && verdictOf(dir) !== 'OK') writeUnattestedScoutReport(dir, agent);
        return publish(dir);
      },
      reserveRecoveryChild({ parentDir: dir, meta, gate }) {
        calls.push(`reserve:${role(dir)}`);
        assert.equal(dir, parentDir);
        assert.equal(gate, held);
        assert.equal(gate.runDir, dir);
        assert.deepEqual(json(dir, 'meta.json'), meta);
        if (recoveryRefusal) return { reserved: false, reason: recoveryRefusal };
        setup(childDir, order);
        writeStatus(dir, { recovery: { child: path.basename(childDir), child_run_id: childId } });
        return { reserved: true, childDir, childRunId: childId, order };
      },
      async prepareChildHandoff(dir) {
        calls.push('handoff:child');
        assert.equal(dir, childDir);
        assert.equal(held, null);
        return childMarked ? { marked: true, token: childId } : { marked: false };
      },
      closeWorkerAttempt(dir, input) {
        calls.push(`close:${role(dir)}`);
        assert.equal(input.observations.endCause, 'completed');
        if (isMarked(dir)) {
          assert.equal(input.gate, held);
          assert.equal(input.gate.runDir, dir);
        } else {
          assert.equal(Object.hasOwn(input, 'gate'), false);
        }
        write(dir, 'reply.txt', `${input.reply}\n`);
      },
      commitRunRecord({ runDir }) {
        calls.push(`commit:${role(runDir)}`);
        assert.equal(held, null);
        assert.ok(exists(runDir, 'reply.txt'));
      },
      exit(code) {
        calls.push('exit');
        assert.equal(held, null);
        exits.push(code);
      },
    };
    setWorkerDir(parentDir);
    try {
      await work({ parentDir, childDir, cfg, deps, calls, exits, execute: () => worker(parentDir, deps) });
    } finally {
      setWorkerDir(null);
      setRun(null, null);
    }
  });
}

const parentPreparation = ['admit:parent', 'run:parent', 'prepare:parent', 'acquire:parent'];

test('a marked pass writes its stop fields, report and verdict under one gate before close and commit', (t) =>
  withWorkerFixture(async ({ parentDir, calls, exits, execute }) => {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (source, target) => {
      if (target === path.join(parentDir, 'report.md')) {
        assert.equal(calls.at(-1), 'publish:parent');
        assert.equal(json(parentDir, 'status.json').elapsed_ms, 17);
        assert.equal(exists(parentDir, 'meta.json'), false);
        calls.push('report:parent');
      }
      return rename(source, target);
    });
    await execute();
    assert.deepEqual(calls, [...parentPreparation, 'publish:parent', 'report:parent', 'close:parent',
      'release:parent', 'commit:parent', 'exit']);
    assert.deepEqual(exits, [EXIT.OK]);
  }));

for (const denial of ['owner-mismatch', 'gate-timeout']) {
  test(`terminal authority denial (${denial}) leaves the run unpublished`, (t) =>
    withWorkerFixture(async ({ parentDir, childDir, calls, exits, execute }) => {
      const stderr = t.mock.method(process.stderr, 'write', () => true);
      const before = read(parentDir, 'status.json');
      await execute();
      assert.deepEqual(calls, [...parentPreparation, 'exit']);
      assert.deepEqual(exits, [EXIT.FAIL]);
      assertUnpublished(parentDir);
      assert.equal(read(parentDir, 'status.json'), before);
      assert.equal(fs.existsSync(childDir), false);
      assert.deepEqual(stderr.mock.calls.map(({ arguments: args }) => args),
        [[`run-codex: worker terminal authority denied: ${denial}\n`]]);
    }, { denial, eligible: true }));
}

const parentRecovery = [...parentPreparation, 'publish:parent', 'reserve:parent', 'close:parent',
  'release:parent', 'commit:parent', 'handoff:child', 'admit:child', 'run:child'];

test('a marked recovery child closes under its own credential after the parent releases', () =>
  withWorkerFixture(async ({ calls, exits, execute }) => {
    await execute();
    assert.deepEqual(calls, [...parentRecovery, 'prepare:child', 'acquire:child', 'publish:child',
      'close:child', 'release:child', 'commit:child', 'exit']);
    assert.deepEqual(exits, [EXIT.OK]);
  }, { eligible: true }));

test('authority denial on the child leaves the already committed parent reply intact', (t) =>
  withWorkerFixture(async ({ parentDir, childDir, calls, exits, execute }) => {
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    await execute();
    assert.deepEqual(calls, [...parentRecovery, 'prepare:child', 'acquire:child', 'exit']);
    assert.deepEqual(exits, [EXIT.FAIL]);
    assert.ok(exists(parentDir, 'reply.txt'));
    assertUnpublished(childDir);
    assert.match(stderr.mock.calls[0].arguments[0], /owner-mismatch/);
  }, { eligible: true, childDenial: 'owner-mismatch' }));

test('an unmarked recovery child uses the existing collect path after the marked parent releases', () =>
  withWorkerFixture(async ({ calls, exits, execute }) => {
    await execute();
    assert.deepEqual(calls, [...parentRecovery, 'collect:child', 'close:child', 'commit:child', 'exit']);
    assert.deepEqual(exits, [EXIT.OK]);
  }, { eligible: true, childMarked: false }));

test('recovery authority refusal releases the gate and prevents all remaining terminal writes', (t) =>
  withWorkerFixture(async ({ parentDir, childDir, calls, exits, execute }) => {
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    await execute();
    assert.deepEqual(calls, [...parentPreparation, 'publish:parent', 'reserve:parent', 'release:parent', 'exit']);
    assert.deepEqual(exits, [EXIT.FAIL]);
    assert.equal(fs.existsSync(childDir), false);
    assert.equal(exists(parentDir, 'reply.txt'), false);
    assert.equal(Object.hasOwn(json(parentDir, 'status.json'), 'recovery_refused'), false);
    assert.match(stderr.mock.calls[0].arguments[0], /authority-refused/);
  }, { eligible: true, recoveryRefusal: 'authority-refused' }));

test('ordinary recovery refusal is kept in status and close observations before release', () =>
  withWorkerFixture(async ({ parentDir, deps, calls, exits, execute }) => {
    const close = deps.closeWorkerAttempt;
    deps.closeWorkerAttempt = (dir, input) => {
      assert.equal(json(parentDir, 'status.json').recovery_refused.reason, 'thread-not-fresh');
      assert.deepEqual(input.observations.recoveryDecision,
        { disposition: 'refused', childRunId: null, reason: 'thread-not-fresh' });
      close(dir, input);
    };
    await execute();
    assert.deepEqual(calls, [...parentPreparation, 'publish:parent', 'reserve:parent', 'close:parent',
      'release:parent', 'commit:parent', 'exit']);
    assert.deepEqual(exits, [EXIT.LIMIT]);
  }, { eligible: true, recoveryRefusal: 'thread-not-fresh' }));

test('a publication exception still releases the gate before propagating', () => {
  const publishError = new Error('injected publish error');
  return withWorkerFixture(async ({ calls, exits, execute }) => {
    await assert.rejects(execute(), (error) => error === publishError);
    assert.deepEqual(calls, [...parentPreparation, 'publish:parent', 'release:parent']);
    assert.deepEqual(exits, []);
  }, { publishError });
});

test('an unmarked parent preserves collect and passes no gate to the attempt closer', () =>
  withWorkerFixture(async ({ calls, exits, execute }) => {
    await execute();
    assert.deepEqual(calls, ['admit:parent', 'run:parent', 'collect:parent', 'close:parent', 'commit:parent', 'exit']);
    assert.deepEqual(exits, [EXIT.OK]);
  }, { marked: false }));

test('a marked build writes the after snapshot before verdict preparation and gate acquisition', () =>
  withWorkerFixture(async ({ parentDir, deps, calls, execute }) => {
    const prepare = deps.prepareVerdict;
    deps.prepareVerdict = (...args) => {
      assert.ok(exists(parentDir, 'state-after.txt'));
      return prepare(...args);
    };
    await execute();
    assert.deepEqual(calls, [...parentPreparation, 'publish:parent', 'close:parent',
      'release:parent', 'commit:parent', 'exit']);
  }, { agent: 'codex-build' }));

test('the real worker gate excludes another waiter through verdict publication', {
  skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false,
}, () => withWorkerFixture(async ({ parentDir: runDir, cfg, deps, exits, execute }) => {
  const runId = parentId;
  const timing = { waitMs: 40, retryMs: 10, answerTimeoutMs: 200 };
  publishRunId(runDir, runId);
  writeStatus(runDir, { settlement_generation: 1 });
  write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
    version: 1, runId, settlementGeneration: 1, orderId: cfg.order_id, phase: '7.4g5c2',
    agent: cfg.agent, registeredAt: finishedAt, requestedModel: 'test-model', requestedModelSource: 'family',
    repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
  }));
  const handoff = await issueAttemptHandoff({ runDir, runId });
  assert.equal(handoff.issued, true);
  writeJson(runDir, 'worker.json', { ...cfg, handoff_token: handoff.token });
  const waitForGate = () => acquireAttemptGate({ runDir, runId, role: 'closer', timing });
  let published = false;
  let closed = false;
  Object.assign(deps, {
    admitWorker,
    acquireTerminalAuthority,
    prepareVerdict,
    async publishVerdict(prepared, options) {
      const verdict = publishVerdict(prepared, options);
      const waiter = await waitForGate();
      try {
        assert.equal(waiter.busy, true);
        assert.equal(waiter.holder.role, 'worker');
        assert.equal(exists(runDir, SETTLEMENT_CLOSE_FILE), false);
        published = true;
      } finally {
        await waiter.release?.();
      }
      return verdict;
    },
    closeWorkerAttempt(dir, input) {
      assert.equal(closeWorkerAttempt(dir, input).settlement, 'settled');
      closed = true;
    },
  });
  await execute();
  const next = await waitForGate();
  try {
    assert.equal(next.gated, true);
    assert.equal(published, true);
    assert.equal(closed, true);
    assert.deepEqual(exits, [exitCodeFor(json(runDir, 'meta.json').status)]);
  } finally {
    await next.release?.();
  }
}));
