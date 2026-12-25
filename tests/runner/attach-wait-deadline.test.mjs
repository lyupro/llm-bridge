import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { markStoredProcessStartProbe } from '../../src/home/lib/process-identity.mjs';
import { tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { attaching, deadPid, fixture, order, run, running } from './attach-fixtures.mjs';

const idle = 300_000;
const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const name = '2026-12-05_193500.rid1_async-start';
const write = (dir, file, body) => fs.writeFileSync(path.join(dir, file), body, 'utf8');
const snapshot = (dir) => fs.readdirSync(dir).sort().map((file) => [file, fs.readFileSync(path.join(dir, file))]);

function boundedPoll(maxPolls, poll) {
  let count = 0;
  return (...args) => {
    assert.ok(++count <= maxPolls, 'attach exceeded the expected number of polls');
    return poll(...args);
  };
}

function setListing(t, phase, probe) {
  const slot = process[Symbol.for('llm-bridge.process-start-listing')];
  const saved = { ...slot };
  Object.assign(slot, { phase, read: probe });
  t.after(() => Object.assign(slot, saved));
  return slot;
}

function assertTimeout({ code, lines }, dir) {
  assert.equal(code, EXIT.FAIL);
  assert.match(lines.at(-1), /no sign of life for five minutes.*nothing was written.*repeat is safe/i);
  assert.ok(lines.at(-1).endsWith(`Log: llm-bridge read ${dir}`));
  assert.ok(lines.every((line) => !line.startsWith('FAIL —') && !line.includes('worker process died')));
}

async function target(t, marked, processStartedAt) {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const status = running(repo, marked
    ? { pid: deadPid(), settlement_generation: 1 }
    : { process_started_at: processStartedAt });
  const dir = run(runsRoot, name, status, { [HEARTBEAT_FILE]: 'last worker heartbeat\n' });
  if (marked) {
    publishRunId(dir, runId);
    write(dir, RUN_REGISTRATION_FILE, runRegistrationBytes({
      version: 1, runId, settlementGeneration: 1, orderId: status.order_id, phase: 'build', agent: status.agent,
      registeredAt: status.started_at, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }));
    const handoff = await issueAttemptHandoff({ runDir: dir, runId, pid: process.pid, processStartedAt });
    assert.equal(handoff.issued, true);
  }
  return { dir, args: order(runsRoot, repo) };
}

async function holdGate(t, dir) {
  const gate = await tryAttemptGate({ runDir: dir, runId, role: 'closer' });
  assert.equal(gate.gated, true);
  t.after(() => gate.release());
  return gate;
}

for (const marked of [false, true]) {
  for (const phase of ['unused', 'spent']) {
    test(`${marked ? 'marked' : 'ordinary'} attach seals an ${phase} slot and times out on the replacement PID`, async (t) => {
      // The test process occupies the departed worker's recorded PID. A spent listing can
      // still contain the original start when reuse happens after the initial sample.
      const oldStart = performance.timeOrigin - 60_000;
      const probe = phase === 'spent' ? markStoredProcessStartProbe(() => oldStart) : null;
      const slot = setListing(t, phase, probe);
      const { dir, args } = await target(t, marked, oldStart);
      const gate = marked && phase === 'unused' ? await holdGate(t, dir) : null;
      const before = snapshot(dir);
      const globalRead = t.mock.fn(() => null);
      const kill = process.kill;
      const signalProbe = t.mock.method(process, 'kill', (pid, signal) => kill.call(process, pid, signal));
      let time = 0;
      const beforeWait = t.mock.fn(async () => {
        assert.equal(slot.phase, 'sealed');
        slot.read = globalRead;
        await gate?.release();
      });
      const result = await attaching({
        ...args, beforeWait, now: () => time,
        waitForPoll: boundedPoll(3, () => { time += 100_000; }),
      });
      assertTimeout(result, dir);
      assert.equal(time, idle);
      assert.equal(beforeWait.mock.callCount(), 1);
      assert.equal(globalRead.mock.callCount(), 0);
      assert.ok(signalProbe.mock.calls.every(({ arguments: args }) => args[1] === 0));
      assert.deepEqual(snapshot(dir), before);
    });
  }
}

for (const marked of [false, true]) {
  test(`a last-poll reply beats ${marked ? 'marked' : 'ordinary'} attach expiry`, async (t) => {
    const slot = setListing(t, 'unused', null);
    const { dir, args } = await target(t, marked, performance.timeOrigin);
    const gate = marked ? await holdGate(t, dir) : null;
    if (marked) write(dir, SETTLEMENT_FILE, 'published receipt\n');
    else write(dir, 'meta.json', '{"status":"OK"}\n');
    let time = 0;
    const { code, lines } = await attaching({
      ...args, now: () => time,
      beforeWait: () => assert.equal(slot.phase, 'sealed'),
      waitForPoll: boundedPoll(3, async () => {
        time += 100_000;
        if (time !== idle) return;
        if (marked) write(dir, 'meta.json', '{"status":"OK"}\n');
        write(dir, 'reply.txt', 'OK — last poll\n');
        await gate?.release();
      }),
    });
    assert.equal(code, EXIT.OK);
    assert.equal(time, idle);
    assert.equal(lines.at(-1), 'OK — last poll');
  });
}

test('gate contention preserves a live run with steady heartbeats', async (t) => {
  setListing(t, 'unused', null);
  const { dir, args } = await target(t, true, performance.timeOrigin);
  const gate = await holdGate(t, dir);
  let time = 0;
  const { code, lines } = await attaching({
    ...args, now: () => time,
    waitForPoll: boundedPoll(4, async () => {
      time += 120_000;
      const stamp = Date.now() / 1000 + time / 1000;
      fs.utimesSync(path.join(dir, HEARTBEAT_FILE), stamp, stamp);
      if (time === 360_000) await gate.release();
      if (time === 480_000) {
        write(dir, 'meta.json', '{"status":"OK"}\n');
        write(dir, SETTLEMENT_FILE, 'published receipt\n');
        write(dir, 'reply.txt', 'OK — after gate contention\n');
      }
    }),
  });
  assert.equal(time, 480_000);
  assert.equal(code, EXIT.OK);
  assert.equal(lines.at(-1), 'OK — after gate contention');
});

test('ordinary attach keeps two extra polls after observing a departed worker', async (t) => {
  setListing(t, 'unused', null);
  const { dir, args } = await target(t, false, performance.timeOrigin);
  let time = 0;
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(signal, 0);
    if (pid === process.pid && time > 0) throw Object.assign(new Error('worker has exited'), { code: 'ESRCH' });
    return kill.call(process, pid, signal);
  });
  const result = await attaching({
    ...args, now: () => time, waitForPoll: boundedPoll(3, () => { time += 500; }),
  });
  assert.equal(time, 1_500);
  assert.equal(result.code, EXIT.FAIL);
  assert.match(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'), /worker process died without recording a verdict/);
  assert.match(result.lines.at(-1), /^FAIL — run worker process died/);
});

test('an ambiguous signal-0 error during the ordinary wait cannot settle a run', async (t) => {
  setListing(t, 'unused', null);
  const { dir, args } = await target(t, false, performance.timeOrigin);
  const before = snapshot(dir);
  let time = 0;
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === process.pid && time > 0) throw Object.assign(new Error('ambiguous signal result'), { code: 'EIO' });
    return kill.call(process, pid, signal);
  });
  assertTimeout(await attaching({
    ...args, now: () => time, waitForPoll: boundedPoll(3, () => { time += 100_000; }),
  }), dir);
  assert.deepEqual(snapshot(dir), before);
});

test('a live marked status using the ordinary loop still times out without settlement', async (t) => {
  const slot = setListing(t, 'unused', null);
  const { dir, args } = await target(t, true, performance.timeOrigin);
  const file = path.join(dir, 'status.json');
  const status = JSON.parse(fs.readFileSync(file, 'utf8'));
  write(dir, 'status.json', JSON.stringify({ ...status, pid: process.pid }));
  const before = snapshot(dir);
  let time = 0;
  assertTimeout(await attaching({
    ...args, now: () => time, waitForPoll: boundedPoll(3, () => { time += 100_000; }),
    beforeWait: () => assert.equal(slot.phase, 'sealed'),
    closer: () => assert.fail('an expired ordinary wait must not call the closer'),
  }), dir);
  assert.deepEqual(snapshot(dir), before);
});
