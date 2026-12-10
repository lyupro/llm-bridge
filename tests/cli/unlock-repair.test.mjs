/** Verifies OW-098 7.4h unlock settlement reporting and legacy output parity. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { unlock } from '../../cli/unlock.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { DEAD_PID } from '../meta/test-fixtures.mjs';
import { withTempTree } from '../temp-tree.mjs';

const startedAt = '2026-12-05T19:35:00.000Z';
const now = Date.parse(startedAt) + 1_000;
const agent = 'codex-build';
const markedPrefix = '2026-12-05_193500.rid1_';

function writeStatus(dir, status) {
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status), 'utf8');
}

function makeRun(root, name, extraStatus) {
  const dir = path.join(root, 'alpha', name);
  fs.mkdirSync(dir, { recursive: true });
  writeStatus(dir, { state: 'running', pid: DEAD_PID, agent, started_at: startedAt, ...extraStatus });
  return dir;
}

function markedRun(root, name, runId, state = 'finished') {
  const dir = makeRun(root, markedPrefix + name, { state, [SETTLEMENT_GENERATION_STATUS_KEY]: 1 });
  publishRunId(dir, runId);
  fs.writeFileSync(path.join(dir, RUN_REGISTRATION_FILE), runRegistrationBytes({
    version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4h', agent,
    registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
    repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
  }));
  // Order G tests the sweep-to-unlock contract. A seal filename admits a terminal run to the double.
  if (state !== 'running') fs.writeFileSync(path.join(dir, SETTLEMENT_SEAL_FILE), '{}\n', 'utf8');
  return dir;
}

test('unlock counts one repaired settlement even when there are no running records to close', () =>
  withTempTree('unlock-repair-', async (root) => {
    const dir = markedRun(root, 'repair', 'c0e8ab00-09df-4d97-a9fe-65d9782f9036');
    const run = path.basename(dir);
    let calledWith;
    const closer = async (runDir) => {
      calledWith = runDir;
      return { outcome: 'receipted' };
    };

    const result = await unlock(['alpha'], { runsRootPath: root, closer, width: 120 });

    assert.equal(calledWith, dir);
    assert.deepEqual(result, {
      exitCode: 0,
      output: [
        'Unlock of project "alpha" completed.',
        'Nothing to close; the store is unchanged.',
        'Completed settlement of 1 marked attempt:',
        `project ${'run'.padEnd(run.length)} state    settlement`,
        `alpha   ${run} finished receipted`,
        'Running records inspected: none.',
        'Live-pid runs with stale heartbeats left untouched: none.',
      ].join('\n'),
    });
  }));

test('unlock lists terminal repairs separately and updates the inspected running row after repair', () =>
  withTempTree('unlock-repair-', async (root) => {
    makeRun(root, 'legacy');
    const receipt = markedRun(root, 'receipt', 'c0e8ab00-09df-4d97-a9fe-65d9782f9036');
    const replay = markedRun(root, 'replay', 'c0e8ab00-09df-4d97-a9fe-65d9782f9037', 'running');
    const closer = async (dir) => {
      if (dir === receipt) return { outcome: 'already_receipted' };
      assert.equal(dir, replay);
      writeStatus(dir, { state: 'failed' });
      return { outcome: 'settled', proof: 'owner_gone' };
    };

    const { exitCode, output } = await unlock(['alpha'], { runsRootPath: root, closer, now, width: 120 });
    const lines = output.split('\n');

    assert.equal(exitCode, 0);
    assert.equal(lines[1], 'Closed 2 running records:');
    assert.deepEqual(lines.slice(2, 5).map((line) => line.split(/ +/)), [
      ['project', 'run', 'state'],
      ['alpha', 'legacy', 'abandoned'],
      ['alpha', path.basename(replay), 'failed'],
    ]);
    assert.equal(lines[5], 'Completed settlement of 1 marked attempt:');
    assert.deepEqual(lines.slice(6, 8).map((line) => line.split(/ +/)), [
      ['project', 'run', 'state', 'settlement'],
      ['alpha', path.basename(receipt), 'finished', 'already_receipted'],
    ]);
    assert.equal(lines[8], 'Running records inspected:');
    assert.equal(lines[10], `alpha   ${path.basename(replay)} 1 second an unknown duration dead     failed`);
  }));

test('unlock includes repair refusal and deferral details and preserves other untouched lines', () =>
  withTempTree('unlock-repair-', async (root) => {
    const outcomes = [
      { outcome: 'refused', reason: 'intent-prefix-conflict', stage: 'reply' },
      { outcome: 'refused', reason: 'close-facts-missing' },
      { outcome: 'deferred', reason: 'writer-alive' },
      { outcome: 'deferred', reason: 'writer-unverified', stage: 'status' },
      { outcome: 'deferred' },
      { outcome: 'unresolved', reason: 'owner-missing', stage: 'owner' },
    ];
    const byRun = new Map(outcomes.map((outcome, index) => [
      markedRun(root, `marked-${index}`, `c0e8ab00-09df-4d97-a9fe-65d9782f903${index}`), outcome,
    ]));
    const closer = async (dir) => byRun.get(dir);

    const { exitCode, output } = await unlock(['alpha'], { runsRootPath: root, closer });

    assert.equal(exitCode, 0);
    assert.deepEqual(output.split('\n').slice(-7), [
      'Marked attempts left untouched:',
      `  alpha/${markedPrefix}marked-0: refused (intent-prefix-conflict at reply)`,
      `  alpha/${markedPrefix}marked-1: refused (close-facts-missing)`,
      `  alpha/${markedPrefix}marked-2: deferred (writer-alive)`,
      `  alpha/${markedPrefix}marked-3: deferred (writer-unverified at status)`,
      `  alpha/${markedPrefix}marked-4: deferred`,
      `  alpha/${markedPrefix}marked-5: unresolved`,
    ]);
  }));

for (const includeMarked of [false, true]) {
  test(`unlock preserves the full legacy report ${includeMarked ? 'with an unresolved marked run' : 'for unmarked runs only'}`,
    () => withTempTree('unlock-legacy-', async (root) => {
      makeRun(root, 'legacy');
      makeRun(root, 'finished', { state: 'finished' });
      if (includeMarked) markedRun(root, 'marked', 'c0e8ab00-09df-4d97-a9fe-65d9782f9036', 'running');
      const marked = `${markedPrefix}marked`;
      const runWidth = includeMarked ? marked.length : 'legacy'.length;

      const result = await unlock(['--all'], { runsRootPath: root, now, width: 120 });

      assert.deepEqual(result, {
        exitCode: 0,
        output: [
          'Unlock of all projects completed.',
          'Closed 1 running record:',
          'project run    state',
          'alpha   legacy abandoned',
          'Running records inspected:',
          `project ${'run'.padEnd(runWidth)} age      silent for          identity state`,
          ...(includeMarked ? [`alpha   ${marked} 1 second an unknown duration dead     running`] : []),
          `alpha   ${'legacy'.padEnd(runWidth)} 1 second an unknown duration dead     abandoned`,
          'Live-pid runs with stale heartbeats left untouched: none.',
          ...(includeMarked ? ['Marked attempts left untouched:', `  alpha/${marked}: unresolved`] : []),
        ].join('\n'),
      });
    }));
}
