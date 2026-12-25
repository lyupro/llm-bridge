/** OW-149 D2 seals both attach wait paths before they release the order claim. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { HEARTBEAT_FILE } from '../src/home/lib/heartbeat.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../src/home/lib/meta/run-registration-record.mjs';
import { tryAttemptGate } from '../src/home/lib/runner/attempt-gate.mjs';
import { issueAttemptHandoff } from '../src/home/lib/runner/attempt-handoff.mjs';
import { EXIT } from '../src/home/lib/runner/exit-codes.mjs';
import { publishRunId } from '../src/home/lib/runner/run-id.mjs';
import { countProcessStarts, isolatedCommandTest } from './process-start-counter.mjs';
import { attaching, deadPid, fixture, order, run, running } from './runner/attach-fixtures.mjs';

const START = '2026-07-01T10:20:30.000Z';
const RUN_ID = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const SLOT = Symbol.for('llm-bridge.process-start-listing');

async function target(t, marked, spent) {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const occupant = process.ppid;
  process.kill(occupant, 0);
  const status = running(repo, {
    pid: marked ? deadPid() : occupant, process_started_at: START,
    ...(marked ? { settlement_generation: 1 } : {}),
  });
  // An ordinary fresh heartbeat leaves the slot unused. Marked attach gets the same
  // initial condition from a busy attempt gate and has to recheck the owner after release.
  const dir = run(runsRoot, '2026-12-05_193500.rid1_async-start', status,
    spent && !marked ? {} : { [HEARTBEAT_FILE]: 'last worker heartbeat\n' });
  if (marked) {
    publishRunId(dir, RUN_ID);
    fs.writeFileSync(path.join(dir, RUN_REGISTRATION_FILE), runRegistrationBytes({
      version: 1, runId: RUN_ID, settlementGeneration: 1, orderId: status.order_id, phase: 'build', agent: status.agent,
      registeredAt: status.started_at, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }), 'utf8');
    const handoff = await issueAttemptHandoff({ runDir: dir, runId: RUN_ID, pid: occupant, processStartedAt: Date.parse(START) });
    assert.equal(handoff.issued, true);
  }
  return { dir, occupant, args: order(runsRoot, repo) };
}

const snapshot = (dir) => fs.readdirSync(dir).sort().map((file) => [file, fs.readFileSync(path.join(dir, file))]);

for (const marked of [false, true]) {
  for (const spent of [false, true]) {
    const name = `${marked ? 'marked' : 'ordinary'} attach starts no queries while waiting with an initially ${spent ? 'spent' : 'unused'} slot`;
    isolatedCommandTest(test, import.meta.url, name, async (t) => {
      const { dir, occupant, args } = await target(t, marked, spent);
      const calls = countProcessStarts(t, { starts: new Map([[occupant, START]]) });
      const gate = marked && !spent ? await tryAttemptGate({ runDir: dir, runId: RUN_ID, role: 'closer' }) : null;
      if (gate) {
        assert.equal(gate.gated, true);
        t.after(() => gate.release());
      }
      const before = snapshot(dir);
      let beforeWaitCalls = 0;
      let startsAtWait;
      let time = 0;
      const result = await attaching({
        ...args,
        beforeWait: async () => {
          beforeWaitCalls += 1;
          startsAtWait = calls.length;
          assert.equal(process[SLOT].phase, 'sealed');
          await gate?.release();
          if (!marked && !spent) {
            const stale = new Date('2001-01-01T00:00:00.000Z');
            fs.utimesSync(path.join(dir, HEARTBEAT_FILE), stale, stale);
          }
        },
        now: () => time,
        waitForPoll: () => {
          time += 100_000;
          assert.ok(time <= 300_000, 'attach exceeded its poll budget');
        },
      });

      assert.equal(beforeWaitCalls, 1);
      assert.equal(startsAtWait, spent ? 1 : 0, calls.map(({ stack }) => stack).join('\n'));
      assert.equal(calls.length - startsAtWait, 0, calls.slice(startsAtWait).map(({ stack }) => stack).join('\n'));
      assert.equal(time, 300_000);
      assert.equal(result.code, EXIT.FAIL);
      assert.match(result.lines.at(-1), /no sign of life for five minutes.*nothing was written.*repeat is safe/i);
      assert.deepEqual(snapshot(dir), before);
    });
  }
}
