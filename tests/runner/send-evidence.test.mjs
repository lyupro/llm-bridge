/** OW-098 D29/D30: each attempt preserves the exact bytes and proof of its own send. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { setRun, setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { publishSendEvidence } from '../../src/home/lib/runner/send-evidence.mjs';
import { worker, WORKER_DEPS } from '../../src/home/lib/runner/worker.mjs';
import { withTempTree } from '../temp-tree.mjs';

const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const CHILD_ID = '23456789-abcd-4efa-9bcd-23456789abcd';
const FILE = 'send-evidence.json';
const CONFLICT_FILE = 'send-evidence.json.conflict.json';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const completed = (bytes) => ({ status: 'completed', stdinSha256: sha256(bytes), bytes: bytes.length });
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
const json = (dir, file) => JSON.parse(read(dir, file));
const exists = (dir, file) => fs.existsSync(path.join(dir, file));
const writeJson = (dir, file, value) => fs.writeFileSync(path.join(dir, file), JSON.stringify(value), 'utf8');

const prefix = Buffer.from('Prompt\n', 'utf8');
const body = Buffer.from([0xc3, 0xa9, 0x0d, 0x0a, 0xff]);
const task = Buffer.concat([prefix, body, Buffer.from('\nSuffix\n', 'utf8')]);
const bodyWitness = { offset: prefix.length, length: body.length, sha256: sha256(body) };

test('completed evidence freezes the v1 shape, key order and newline', () =>
  withTempTree('send-evidence-', (runDir) => {
    publishRunId(runDir, RUN_ID);
    const send = completed(task);
    assert.equal(publishSendEvidence({ runDir, send, taskBodySha256: bodyWitness.sha256 }).outcome, 'published');
    assert.equal(read(runDir, FILE), JSON.stringify({
      version: 1,
      runId: RUN_ID,
      outcome: 'completed',
      stdinSha256: sha256(task),
      stdinBytes: task.length,
      taskBodySha256: sha256(body),
      bodyIncludedAndWriteCompleted: true,
      error: null,
    }) + '\n');
  }));

for (const [status, error] of [['failed', 'EPIPE'], ['unknown', null]]) {
  test(`${status} writes leave the stdin digest, byte count and inclusion claim null`, () =>
    withTempTree('send-evidence-', (runDir) => {
      publishRunId(runDir, RUN_ID);
      const send = { ...completed(task), status, error: 'EPIPE' };
      publishSendEvidence({ runDir, send, taskBodySha256: bodyWitness.sha256 });
      assert.deepEqual(json(runDir, FILE), {
        version: 1, runId: RUN_ID, outcome: status, stdinSha256: null, stdinBytes: null,
        taskBodySha256: bodyWitness.sha256, bodyIncludedAndWriteCompleted: null, error,
      });
    }));
}

test('an identical repeat leaves no send conflict and later conflicts preserve the first witness and dispute', () =>
  withTempTree('send-evidence-', (runDir) => {
    publishRunId(runDir, RUN_ID);
    const input = { runDir, send: completed(task), taskBodySha256: null };
    assert.equal(publishSendEvidence(input).outcome, 'published');
    const first = read(runDir, FILE);
    assert.equal(publishSendEvidence(input).outcome, 'existing');
    assert.equal(exists(runDir, 'stderr.log'), false);
    assert.equal(exists(runDir, CONFLICT_FILE), false);
    assert.equal(publishSendEvidence({ ...input, send: { status: 'unknown' } }).outcome, 'conflict');
    assert.equal(read(runDir, FILE), first);
    const rejected = { ...JSON.parse(first), outcome: 'unknown', stdinSha256: null, stdinBytes: null };
    const dispute = read(runDir, CONFLICT_FILE);
    assert.deepEqual(JSON.parse(dispute), {
      version: 1, runId: RUN_ID, file: FILE,
      existingSha256: sha256(first), rejectedSha256: sha256(`${JSON.stringify(rejected)}\n`),
    });
    assert.match(read(runDir, 'stderr.log'), /send-evidence\.json: Publication conflict/);
    assert.equal(publishSendEvidence({ ...input, send: { status: 'failed', error: 'EPIPE' } }).outcome, 'conflict');
    assert.equal(read(runDir, FILE), first);
    assert.equal(read(runDir, CONFLICT_FILE), dispute);
  }));

test('send conflict recording failure is noted and preserves the conflict result', (t) =>
  withTempTree('send-evidence-', (runDir) => {
    publishRunId(runDir, RUN_ID);
    const input = { runDir, send: completed(task), taskBodySha256: null };
    assert.equal(publishSendEvidence(input).outcome, 'published');
    const first = read(runDir, FILE);
    const linkSync = fs.linkSync;
    t.mock.method(fs, 'linkSync', (source, destination) => {
      if (destination === path.join(runDir, CONFLICT_FILE)) throw new Error('injected conflict write failure');
      return linkSync(source, destination);
    });
    assert.equal(publishSendEvidence({ ...input, send: { status: 'unknown' } }).outcome, 'conflict');
    assert.equal(read(runDir, FILE), first);
    const stderr = read(runDir, 'stderr.log');
    assert.match(stderr, /send-evidence\.json: Publication conflict/);
    assert.match(stderr, /could not record publication conflict: injected conflict write failure/);
  }));

for (const [label, invalid] of [['missing', null], ['invalid', { version: 1, runId: 'invalid' }]]) {
  test(`stderr records a ${label} ID and send evidence is absent`, () =>
    withTempTree('send-evidence-', (runDir) => {
      if (invalid) writeJson(runDir, 'run-id.json', invalid);
      const result = publishSendEvidence({ runDir, send: completed(task), taskBodySha256: null });
      assert.equal(result.outcome, 'skipped');
      assert.equal(exists(runDir, FILE), false);
      assert.match(read(runDir, 'stderr.log'), /send-evidence\.json: .*no valid run ID/);
    }));
}

const finishedAt = '2026-12-10T00:50:00.000Z';

function withWorker(work, { taskBody = bodyWitness, prompt = task, recover = false, refusal = false } = {}) {
  return withTempTree('send-evidence-worker-', async (root) => {
    const parentDir = path.join(root, 'parent');
    const childDir = path.join(root, 'child');
    const cfg = { agent: 'codex-scout', repo: root, args: ['exec'], budget_minutes: 1, task_body: taskBody };
    const order = { ...cfg, args: ['exec', 'resume', 'thread'], task_body: null };
    const continuation = Buffer.from('Continue the previous attempt.\r\n', 'utf8');
    const dirs = [];
    const prepared = [];
    const exits = [];

    function setup(dir, workerCfg, bytes, runId) {
      fs.mkdirSync(dir);
      writeJson(dir, 'worker.json', workerCfg);
      writeJson(dir, 'status.json', { state: 'running' });
      fs.writeFileSync(path.join(dir, 'task.md'), bytes);
      publishRunId(dir, runId);
    }

    setup(parentDir, cfg, prompt, RUN_ID);
    const deps = {
      ...WORKER_DEPS,
      async admitWorker({ runDir }) {
        return refusal ? { admitted: true } : {
          admitted: true, credential: { runId: runDir === parentDir ? RUN_ID : CHILD_ID },
        };
      },
      async runCodex(_args, bytes, eventsPath, _budget, { onSendOutcome }) {
        const dir = path.dirname(eventsPath);
        dirs.push(dir);
        assert.ok(Buffer.isBuffer(bytes));
        assert.deepEqual(bytes, dir === parentDir ? prompt : continuation);
        const send = completed(bytes);
        onSendOutcome(send);
        // D29 requires publication in the callback even if runCodex has not returned yet.
        assert.equal(json(dir, FILE).stdinSha256, send.stdinSha256);
        assert.equal(exists(dir, 'meta.json'), false);
        return { exit: 0, stoppedOnDeadline: false, elapsedMs: 1, stdioDrained: true,
          stop: { trigger: 'exit', stopped_at: finishedAt }, send };
      },
      prepareVerdict(dir) {
        prepared.push(dir);
        assert.equal(json(dir, FILE).outcome, 'completed');
        return { dir };
      },
      async acquireTerminalAuthority() {
        return { authorized: true, gate: {}, release: async () => {} };
      },
      publishVerdict({ dir }) {
        const recoveryAllowed = dir === parentDir && recover;
        const meta = { status: recoveryAllowed ? 'LIMIT' : 'OK', finished_at: finishedAt,
          continuation_eligibility: { automatic: { allowed: recoveryAllowed } } };
        return { meta, reply: 'Fixture reply' };
      },
      reserveRecoveryChild() {
        assert.equal(recover, true);
        setup(childDir, order, continuation, CHILD_ID);
        return { reserved: true, childDir, childRunId: CHILD_ID, order };
      },
      prepareChildHandoff: async () => ({ marked: false }),
      commitRunRecord() {},
      exit: (code) => exits.push(code),
    };

    setWorkerDir(parentDir);
    try {
      await work({ parentDir, childDir, continuation, deps, dirs, prepared, exits,
        execute: () => worker(parentDir, deps) });
    } finally {
      setWorkerDir(null);
      setRun(null, null);
    }
  });
}

test('a fresh file-channel pass reads task.md once and sends that very Buffer before verdict preparation', (t) =>
  withWorker(async ({ parentDir, deps, dirs, prepared, exits, execute }) => {
    const taskPath = path.join(parentDir, 'task.md');
    const readFileSync = fs.readFileSync;
    const reads = [];
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      const value = readFileSync(file, ...args);
      if (file === taskPath) reads.push(value);
      return value;
    });
    const runCodex = deps.runCodex;
    deps.runCodex = (args, sent, ...rest) => {
      assert.equal(reads.length, 1);
      assert.equal(sent, reads[0]);
      return runCodex(args, sent, ...rest);
    };
    await execute();
    assert.equal(reads.length, 1);
    assert.deepEqual(dirs, [parentDir]);
    assert.deepEqual(prepared, [parentDir]);
    assert.deepEqual(exits, [EXIT.OK]);
    assert.equal(json(parentDir, FILE).taskBodySha256, bodyWitness.sha256);
    assert.equal(json(parentDir, FILE).bodyIncludedAndWriteCompleted, true);
  }));

const tamperedTask = Buffer.from(task);
tamperedTask[bodyWitness.offset] ^= 1;

for (const [label, options] of [
  ['changed body byte', { prompt: tamperedTask }],
  ['negative offset', { taskBody: { ...bodyWitness, offset: -1 } }],
  ['fractional length', { taskBody: { ...bodyWitness, length: 1.5 } }],
  ['offset beyond EOF', { taskBody: { offset: task.length + 1, length: 0, sha256: sha256(Buffer.alloc(0)) } }],
  ['length beyond EOF', { taskBody: { ...bodyWitness, length: task.length, sha256: sha256(task.subarray(prefix.length)) } }],
]) {
  test(`${label} refuses the worker before spawning Codex`, () =>
    withWorker(async ({ parentDir, dirs, prepared, exits, execute }) => {
      await execute();
      assert.deepEqual(dirs, []);
      assert.deepEqual(prepared, []);
      assert.deepEqual(exits, [EXIT.FAIL]);
      assert.equal(exists(parentDir, FILE), false);
      assert.equal(json(parentDir, 'status.json').state, 'aborted_pre_start');
      assert.match(read(parentDir, 'reply.txt'), /FAIL — task body integrity mismatch in task\.md/);
      assert.match(read(parentDir, 'reply.txt'), /Codex was not started; quota was not spent/);
    }, { ...options, refusal: true }));
}

test('a task_body: null worker order records the send with null body fields', () =>
  withWorker(async ({ parentDir, exits, execute }) => {
    await execute();
    assert.deepEqual(exits, [EXIT.OK]);
    const record = json(parentDir, FILE);
    assert.equal(record.stdinSha256, sha256(task));
    assert.equal(record.taskBodySha256, null);
    assert.equal(record.bodyIncludedAndWriteCompleted, null);
  }, { taskBody: null }));

test('a conflicting send record leaves the verdict and the original evidence intact', () =>
  withWorker(async ({ parentDir, prepared, exits, execute }) => {
    publishSendEvidence({ runDir: parentDir, send: completed(task), taskBodySha256: null });
    const first = read(parentDir, FILE);
    await execute();
    assert.deepEqual(prepared, [parentDir]);
    assert.deepEqual(exits, [EXIT.OK]);
    assert.equal(read(parentDir, 'reply.txt'), 'Fixture reply\n');
    assert.equal(read(parentDir, FILE), first);
    assert.match(read(parentDir, 'stderr.log'), /Publication conflict/);
  }));

test('an automatic-recovery child writes its own evidence without the parent body claim', () =>
  withWorker(async ({ parentDir, childDir, continuation, dirs, prepared, exits, execute }) => {
    await execute();
    assert.deepEqual(exits, [EXIT.OK]);
    assert.deepEqual(dirs, [parentDir, childDir]);
    assert.deepEqual(prepared, dirs);
    const parent = json(parentDir, FILE);
    assert.equal(parent.runId, RUN_ID);
    assert.equal(parent.stdinSha256, sha256(task));
    assert.equal(parent.bodyIncludedAndWriteCompleted, true);
    assert.deepEqual(json(childDir, FILE), {
      version: 1, runId: CHILD_ID, outcome: 'completed', stdinSha256: sha256(continuation),
      stdinBytes: continuation.length, taskBodySha256: null, bodyIncludedAndWriteCompleted: null, error: null,
    });
  }, { recover: true }));
