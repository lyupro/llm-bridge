/** Verifies OW-098 7.4h sweep repair discovery, result reporting, and legacy abandonment parity. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import {
  SETTLEMENT_INTENT_FILE, settlementIntentBytes,
} from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { markAbandoned } from '../../src/home/lib/meta/run-state.mjs';
import { sweepAbandonedRuns } from '../../src/home/lib/runner/abandoned-sweep.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { collectRunSettlementFacts } from '../../src/home/lib/runner/run-settlement-facts.mjs';
import { sealRunSettlement } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { hasPendingIntent } from '../../src/home/lib/runner/settlement-repair.mjs';
import { DEAD_PID } from '../meta/test-fixtures.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const startedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const agent = 'codex-build';
const run = '2026-12-05_193500.rid1_parent';
const registration = {
  version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4h', agent,
  registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const write = (dir, name, contents) => fs.writeFileSync(path.join(dir, name), contents, 'utf8');
const snapshot = (dir) => fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name))]);

function makeRun(runsRoot, name, extraStatus) {
  const runDir = path.join(runsRoot, name);
  fs.mkdirSync(runDir, { recursive: true });
  write(runDir, 'status.json', JSON.stringify({
    state: 'running', pid: DEAD_PID, agent, retention: { bytes_freed: 123 }, ...extraStatus,
  }));
  return runDir;
}

function markedRun(runsRoot, state = 'finished') {
  const runDir = makeRun(runsRoot, run, { state, [SETTLEMENT_GENERATION_STATUS_KEY]: 1 });
  publishRunId(runDir, runId);
  write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes(registration));
  return runDir;
}

// Discovery uses entry presence, so the double can exercise dispatch without building the repair evidence.
for (const [label, state, files, called] of [
  ['seal-only', 'finished', [SETTLEMENT_SEAL_FILE], true],
  ['intent', 'failed', [SETTLEMENT_INTENT_FILE], true],
  ['close', 'finished', [SETTLEMENT_CLOSE_FILE, 'meta.json'], true],
  ['verdict-only', 'finished', ['meta.json'], true],
  ['receipted', 'finished', [SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, SETTLEMENT_INTENT_FILE], false],
  ['none', 'finished', [], false],
  ['running without repair evidence', 'running', [], true],
  ['running with receipt evidence', 'running', [SETTLEMENT_FILE], true],
]) {
  test(`sweep discovery handles ${label}`, (t) => withTempTree('abandoned-sweep-repair-', async (root) => {
    const runDir = markedRun(root, state);
    for (const file of files) write(runDir, file, '{}\n');
    const before = snapshot(runDir);
    const closer = t.mock.fn(async () => ({ outcome: 'owner-alive' }));
    assert.deepEqual(await sweepAbandonedRuns(root, '', { closer }), {
      changed: [], unresolved: called ? [{ run, outcome: 'owner-alive', reason: undefined }] : [],
    });
    assert.deepEqual(closer.mock.calls.map(({ arguments: [dir] }) => dir), called ? [runDir] : []);
    assert.deepEqual(snapshot(runDir), before);
  }));
}

test('running integrity markers stay unresolved and terminal integrity markers stay skipped', (t) =>
  withTempTree('abandoned-sweep-integrity-', async (root) => {
    const fields = { [SETTLEMENT_GENERATION_STATUS_KEY]: 1 };
    const running = makeRun(root, `${run}-running`, fields);
    const finished = makeRun(root, `${run}-finished`, { ...fields, state: 'finished' });
    write(finished, 'meta.json', '{"status":"OK"}\n');
    const before = [running, finished].map(snapshot);
    const closer = t.mock.fn();
    assert.deepEqual(await sweepAbandonedRuns(root, '', { closer }), {
      changed: [], unresolved: [{ run: `${run}-running`, outcome: 'unresolved', reason: 'marker: conflict' }],
    });
    assert.equal(closer.mock.callCount(), 0);
    assert.deepEqual([running, finished].map(snapshot), before);
  }));

test('unmarked runs match legacy results and bytes under the same clock', (t) =>
  withTempTree('abandoned-sweep-legacy-', async (root) => {
    const runsRoot = path.join(root, 'mixed', 'project');
    const legacyRoot = path.join(root, 'legacy', 'project');
    write(makeRun(runsRoot, 'legacy'), 'state-before.txt', '');
    write(makeRun(runsRoot, 'legacy-repair'), 'meta.json', `  { "status": "OK", "finished_at": "${finishedAt}" }\r\n`);
    makeRun(runsRoot, 'legacy-terminal', { state: 'finished' });
    fs.cpSync(runsRoot, legacyRoot, { recursive: true });
    markedRun(runsRoot);

    const closer = t.mock.fn();
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(finishedAt) });
    const legacyChanges = markAbandoned(legacyRoot, '');
    assert.deepEqual(legacyChanges, [{ run: 'legacy', state: 'abandoned' }, { run: 'legacy-repair', state: 'finished' }]);
    assert.deepEqual(await sweepAbandonedRuns(runsRoot, '', { closer }), { changed: legacyChanges, unresolved: [] });
    assert.equal(closer.mock.callCount(), 0);
    for (const name of fs.readdirSync(legacyRoot)) {
      assert.deepEqual(snapshot(path.join(runsRoot, name)), snapshot(path.join(legacyRoot, name)), name);
    }
  }));

for (const [outcome, state, optionalFields] of [
  ['settled', 'failed', { proof: 'owner_gone' }],
  ['receipted', 'abandoned', {}],
  ['already_receipted', 'aborted_pre_start', {}],
]) {
  test(`reports ${outcome} using status written by the closer`, () => withTempTree('sweep-changed-', async (root) => {
    const runDir = markedRun(root);
    write(runDir, SETTLEMENT_SEAL_FILE, '{}\n');
    const closer = async (dir) => {
      assert.equal(dir, runDir);
      write(dir, 'status.json', JSON.stringify({ state }));
      return { outcome, ...optionalFields };
    };
    assert.deepEqual(await sweepAbandonedRuns(root, '', { closer }), {
      changed: [{ run, state, settlement: outcome, ...optionalFields }], unresolved: [],
    });
  }));

  test(`reports ${outcome} for a running attempt as a closed running record`, () =>
    withTempTree('sweep-running-repair-', async (root) => {
      const runDir = markedRun(root, 'running');
      write(runDir, SETTLEMENT_SEAL_FILE, '{}\n');
      const closer = async (dir) => {
        assert.equal(dir, runDir);
        write(dir, 'status.json', JSON.stringify({ state }));
        return { outcome, ...optionalFields };
      };
      assert.deepEqual(await sweepAbandonedRuns(root, '', { closer }), {
        changed: [{ run, state }], unresolved: [],
      });
    }));
}

for (const result of [
  { outcome: 'deferred', reason: 'writer-alive' },
  { outcome: 'refused', reason: 'intent-prefix-conflict', stage: 'reply' },
  { outcome: 'refused', reason: 'close-facts-missing' },
  { outcome: 'none' },
  { outcome: 'unsealed' },
]) {
  test(`reports ${result.outcome}${result.reason ? ` (${result.reason})` : ''} as unresolved`, () =>
    withTempTree('sweep-unresolved-', async (root) => {
      const runDir = markedRun(root);
      write(runDir, 'meta.json', '{"status":"OK"}\n');
      assert.deepEqual(await sweepAbandonedRuns(root, '', { closer: async () => result }), {
        changed: [], unresolved: [{ run, reason: undefined, ...result }],
      });
    }));
}

test('a legacy closed result still reports only the intent state', () => withTempTree('sweep-closed-', async (root) => {
  const runDir = markedRun(root);
  write(runDir, SETTLEMENT_INTENT_FILE, '{}\n');
  const closer = async () => ({ outcome: 'closed', intent: { statusPatch: { state: 'failed' } }, proof: 'owner_gone' });
  assert.deepEqual(await sweepAbandonedRuns(root, '', { closer }), {
    changed: [{ run, state: 'failed' }], unresolved: [],
  });
}));

test('the relocated pending-intent helper distinguishes absence, pending replay, and a valid seal', () =>
  withTempTree('sweep-pending-intent-', (root) => {
    const runDir = markedRun(root, 'failed');
    const verdict = { agent, status: 'FAIL', finished_at: finishedAt, reason: 'frozen abandonment reason' };
    const close = {
      finishedAt, endCause: 'infrastructure_failure', endCauseReason: null, reply: 'FAIL — frozen abandonment reply',
      recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
    };
    assert.equal(hasPendingIntent(runDir), false);

    write(runDir, SETTLEMENT_INTENT_FILE, settlementIntentBytes({
      version: 1, runId, ownerGeneration: 3,
      proof: { kind: 'owner_gone', ownerRole: 'worker', ownerPid: 123, ownerGeneration: 2, identity: 'dead' },
      verdict, statusPatch: { state: 'failed', status: 'FAIL', finished_at: finishedAt }, close,
    }));
    assert.equal(hasPendingIntent(runDir), true);

    write(runDir, 'meta.json', JSON.stringify(verdict));
    sealRunSettlement(runDir, collectRunSettlementFacts(runDir, { registration, ...close }));
    assert.equal(hasPendingIntent(runDir), false);
  }));
