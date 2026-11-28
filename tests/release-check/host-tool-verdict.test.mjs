/** Guards the offline verdicts and the failure cases identified by Plan_84 D2 and advice risk r4. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newAttempt, validateAttempt } from '../../scripts/release-check/host-tool-record.mjs';
import {
  exitCodeFor, judgeAttempt, judgeHostIdentity, judgeReattach, judgeRefusal, judgeVerbatim,
} from '../../scripts/release-check/host-tool-verdict.mjs';

const first = { kind: 'RUN', runId: 'run-1', runDir: '/probe/runs/run-1' };
const passingObservations = {
  identity: { requested: '1.19.6', preflight: '1.19.6', session: '1.19.6' },
  verbatim: { expected: '  実行 ✓\r\nRUN=run-1\r\n', toolResult: '  実行 ✓\r\nRUN=run-1\r\n' },
  refusal: {
    toolResult: 'error: REFUSED\n', refusalMarker: 'REFUSED', launchAttempts: 0,
    runFoldersBefore: ['run-1', 'run-2'], runFoldersAfter: ['run-2', 'run-1', 'run-2'], runsRootUnchanged: true,
  },
  reattach: {
    first, interrupted: true, second: { ...first, kind: 'ATTACH', runDir: '\\probe\\runs\\.\\run-1\\' },
    liveAtAttach: true, launchCount: 1, finalRunId: 'run-1',
  },
};

const verified = {
  V: { outcome: 'verified', reason: 'verbatim-match' },
  R: { outcome: 'verified', reason: 'refusal-returned' },
  A: { outcome: 'verified', reason: 'same-run-attached' },
};

function assertRecordVerdicts(verdicts, expected, message) {
  assert.deepEqual(verdicts, expected, message);
  const attempt = newAttempt({
    host: 'opencode', host_version: '1.19.6', platform: process.platform,
    probe_revision: 'a'.repeat(40), bridge_version: '0.8.3', verdicts,
  });
  assert.deepEqual(validateAttempt(attempt), [], message);
}

function assertVerdict(cell, actual, outcome, reason, message) {
  assertRecordVerdicts({ ...verified, [cell]: actual }, { ...verified, [cell]: { outcome, reason } }, message);
}

test('V verifies the full string, including non-ASCII text, whitespace, and an empty payload', () => {
  assertVerdict('V', judgeVerbatim(passingObservations.verbatim), 'verified', 'verbatim-match');
  assertVerdict('V', judgeVerbatim({ expected: '', toolResult: '' }), 'verified', 'verbatim-match');
});

test('V rejects the advice risk r4 payload substitutions and non-string values', () => {
  const { expected } = passingObservations.verbatim;
  const cases = {
    paraphrase: 'Run 1 started successfully.',
    'trimmed trailing newline': expected.trimEnd(),
    'changed line endings': expected.replaceAll('\r\n', '\n'),
    'different Unicode text': expected.replace('✓', '✗'),
    'non-string payload': [expected],
  };
  for (const [label, toolResult] of Object.entries(cases)) {
    assertVerdict('V', judgeVerbatim({ expected, toolResult }), 'failed', 'verbatim-mismatch', label);
  }
  assertVerdict('V', judgeVerbatim({ expected: 42, toolResult: 42 }), 'failed', 'verbatim-mismatch');
});

test('V requires both runner output and a tool event to witness Plan_84 D2', () => {
  for (const missing of [null, undefined]) {
    const { expected } = passingObservations.verbatim;
    const absentTool = judgeVerbatim({ expected, toolResult: missing, assistantReply: expected });
    assertVerdict('V', absentTool, 'inconclusive', 'no-tool-event');
    const absentRunner = judgeVerbatim({ expected: missing, toolResult: expected });
    assertVerdict('V', absentRunner, 'inconclusive', 'missing-expected-output');
  }
});

test('R verifies the refusal marker with zero launches, equal folder sets, and an unchanged root', () => {
  assertVerdict('R', judgeRefusal(passingObservations.refusal), 'verified', 'refusal-returned');
});

test('R fails for a refusal after launch, a changed folder set, or a changed root', () => {
  const cases = {
    'refusal after launch': { launchAttempts: 1 },
    'new folder': { runFoldersAfter: ['run-2', 'run-3'] },
    'removed folder': { runFoldersAfter: ['run-2'] },
    'root changed': { runsRootUnchanged: false },
    'launch with missing tool event': { launchAttempts: 1, toolResult: null },
  };
  for (const [label, changes] of Object.entries(cases)) {
    const actual = judgeRefusal({ ...passingObservations.refusal, ...changes });
    assertVerdict('R', actual, 'failed', 'side-effect-observed', label);
  }
  const noRefusal = judgeRefusal({ ...passingObservations.refusal, toolResult: '' });
  assertVerdict('R', noRefusal, 'failed', 'no-refusal-returned');
});

test('R requires the tool event, refusal marker, and each side-effect witness', () => {
  for (const field of Object.keys(passingObservations.refusal)) {
    for (const missing of [null, undefined]) {
      const reason = field === 'toolResult' ? 'no-tool-event' : 'missing-side-effect-evidence';
      const actual = judgeRefusal({ ...passingObservations.refusal, [field]: missing });
      assertVerdict('R', actual, 'inconclusive', reason, field);
    }
  }
  const emptyMarker = judgeRefusal({ ...passingObservations.refusal, refusalMarker: '' });
  assertVerdict('R', emptyMarker, 'inconclusive', 'missing-side-effect-evidence');
});

test('A verifies an interrupted wait followed by a live attach to the same normalized path', () => {
  const observation = passingObservations.reattach;
  assertVerdict('A', judgeReattach(observation), 'verified', 'same-run-attached');
  const second = { ...observation.second, runDir: '/PROBE/RUNS/RUN-1' };
  const actual = judgeReattach({ ...observation, second });
  if (process.platform === 'win32') {
    assertVerdict('A', actual, 'verified', 'same-run-attached');
  } else {
    assertVerdict('A', actual, 'failed', 'new-run-started');
  }
});

test('A rejects replacement runs, late attaches, and inconsistent launch evidence', () => {
  const observation = passingObservations.reattach;
  const { second } = observation;
  const replacements = {
    'second RUN with the same identity': { second: { ...second, kind: 'RUN' } },
    'different run ID': { second: { ...second, runId: 'run-2' } },
    'different run folder': { second: { ...second, runDir: '/probe/runs/run-2' } },
    'second launch': { launchCount: 2 },
    'result from a different run': { finalRunId: 'run-2' },
    'replacement despite missing final result': { second: { ...second, kind: 'RUN' }, finalRunId: null },
  };
  for (const [label, changes] of Object.entries(replacements)) {
    assertVerdict('A', judgeReattach({ ...observation, ...changes }), 'failed', 'new-run-started', label);
  }
  const late = judgeReattach({ ...observation, liveAtAttach: false });
  assertVerdict('A', late, 'failed', 'attach-after-completion');
  for (const changes of [{ first: { ...first, kind: 'ATTACH' } }, { second: { ...second, kind: 'OTHER' } }, { launchCount: 0 }]) {
    assertVerdict('A', judgeReattach({ ...observation, ...changes }), 'failed', 'invalid-reattach-sequence');
  }
});

test('A treats an uninterrupted wait and missing receipt or lifecycle evidence as inconclusive', () => {
  const observation = passingObservations.reattach;
  const uninterrupted = judgeReattach({ ...observation, interrupted: false });
  assertVerdict('A', uninterrupted, 'inconclusive', 'wait-not-interrupted');
  for (const missing of [null, undefined]) {
    for (const field of Object.keys(observation)) {
      const actual = judgeReattach({ ...observation, [field]: missing });
      assertVerdict('A', actual, 'inconclusive', 'missing-reattach-evidence', field);
    }
    for (const receipt of ['first', 'second']) {
      for (const field of ['kind', 'runId', 'runDir']) {
        const actual = judgeReattach({ ...observation, [receipt]: { ...observation[receipt], [field]: missing } });
        assertVerdict('A', actual, 'inconclusive', 'missing-reattach-evidence', `${receipt}.${field}`);
      }
    }
  }
});

test('host identity compares full versions and allows a host without a session version', () => {
  const identity = passingObservations.identity;
  assert.equal(judgeHostIdentity(identity), null);
  assert.equal(judgeHostIdentity({ ...identity, session: undefined }), null);
  assert.equal(judgeHostIdentity({ ...identity, session: null }), null);
  assert.equal(judgeHostIdentity({ requested: '1.19.6 (build 7)', preflight: '1.19.6 (build 7)' }), null);
});

test('Plan_84 D2 invalidates all three witnesses when identity is missing or conflicts', () => {
  const cases = [
    [{ preflight: '1.19.6 (build 7)' }, 'host-version-mismatch'],
    [{ session: '1.19.7' }, 'host-version-mismatch'],
    [{ preflight: null }, 'missing-preflight-version'],
    [{ preflight: undefined }, 'missing-preflight-version'],
    [{ preflight: '' }, 'missing-preflight-version'],
  ];
  for (const [changes, reason] of cases) {
    const identity = { ...passingObservations.identity, ...changes };
    const expected = { outcome: 'inconclusive', reason };
    const actual = judgeHostIdentity(identity);
    for (const cell of ['V', 'R', 'A']) assertVerdict(cell, actual, 'inconclusive', reason);
    assertRecordVerdicts(judgeAttempt({ ...passingObservations, identity }), { V: expected, R: expected, A: expected });
  }
});

test('judgeAttempt keeps independent verdicts and records explicitly skipped observations', () => {
  assertRecordVerdicts(judgeAttempt(passingObservations), verified);
  const skipped = { outcome: 'skipped', reason: 'observation-skipped' };
  assertRecordVerdicts(judgeAttempt({ ...passingObservations, verbatim: null, refusal: null, reattach: null }), {
    V: skipped, R: skipped, A: skipped,
  });
  const mixed = judgeAttempt({
    ...passingObservations,
    refusal: { ...passingObservations.refusal, launchAttempts: 1 },
    reattach: undefined,
  });
  assertRecordVerdicts(mixed, {
    ...verified,
    R: { outcome: 'failed', reason: 'side-effect-observed' },
    A: { outcome: 'inconclusive', reason: 'missing-reattach-evidence' },
  });
});

test('exitCodeFor requires all three verified cells and gives failure precedence', () => {
  const failed = { outcome: 'failed', reason: 'verbatim-mismatch' };
  const inconclusive = { outcome: 'inconclusive', reason: 'missing-side-effect-evidence' };
  const skipped = { outcome: 'skipped', reason: 'observation-skipped' };
  assert.equal(exitCodeFor(verified), 0);
  assert.equal(exitCodeFor({ ...verified, V: failed }), 1);
  assert.equal(exitCodeFor({ ...verified, R: inconclusive }), 2);
  assert.equal(exitCodeFor({ ...verified, A: skipped }), 2);
  assert.equal(exitCodeFor({ ...verified, V: failed, R: inconclusive }), 1);
  assert.equal(exitCodeFor({ V: verified.V, R: verified.R }), 2);
});
