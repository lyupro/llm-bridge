/** OW-098 D22 keeps legacy abandonment separate from attempt-owner settlement. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readJson } from '../../src/home/lib/meta/paths.mjs';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { line } from '../../src/home/lib/meta/paths.mjs';
import { readAttemptOwner } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { readSettlementIntent } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { encodeSnapshot } from '../../src/home/lib/meta/snapshot-format.mjs';
import { markAbandoned } from '../../src/home/lib/meta/run-state.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { sweepAbandonedRuns } from '../../src/home/lib/runner/abandoned-sweep.mjs';
import { tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { DEAD_PID } from '../meta/test-fixtures.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const startedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const agent = 'codex-build';
const deadStatusPid = 999999999;
const write = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text, 'utf8');
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const snapshot = (dir) => fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name))]);
const ownerOptions = (pid) => ({ pid, processStartedAt: Date.parse(startedAt), now: () => new Date(startedAt) });
const markedName = (slug) => `2026-12-05_193500.rid1_${slug}`;

function makeRun(root, name, extraStatus) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  write(dir, 'status.json', JSON.stringify({
    state: 'running', pid: deadStatusPid, agent, retention: { bytes_freed: 123 }, ...extraStatus,
  }));
  return dir;
}

function markedRun(root, name, extraStatus) {
  const runDir = makeRun(root, markedName(name), { settlement_generation: 1, ...extraStatus });
  publishRunId(runDir, runId);
  write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
    version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g6e', agent,
    registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
    repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
  }));
  return { runDir, runId };
}

async function seedOwner(attempt, pid) {
  const { issued } = await issueAttemptHandoff({ ...attempt, ...ownerOptions(pid) });
  assert.equal(issued, true);
}

test('the sweep preserves legacy bytes and awaits each gated D22 outcome', {
  skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false,
}, (t) => withTempTree('abandoned-sweep-', async (root) => {
  const runsRoot = path.join(root, 'mixed', 'project');
  const legacyRoot = path.join(root, 'legacy', 'project');
  const legacy = makeRun(runsRoot, 'legacy');
  write(legacy, 'state-before.txt', '');
  const repaired = makeRun(runsRoot, 'legacy-repair');
  write(repaired, 'meta.json', `  { "status": "OK", "finished_at": "${finishedAt}" }\r\n`);
  fs.cpSync(runsRoot, legacyRoot, { recursive: true });

  const throwing = markedRun(runsRoot, 'a-throws', { agent: null });
  const busy = markedRun(runsRoot, 'b-busy');
  const live = markedRun(runsRoot, 'c-live');
  const unverified = markedRun(runsRoot, 'd-unverified');
  const repair = markedRun(runsRoot, 'e-repair');
  const dead = markedRun(runsRoot, 'z-dead');
  const done = markedRun(runsRoot, 'z-finished', { state: 'finished' });
  const corrupt = makeRun(runsRoot, markedName('f-integrity'), { settlement_generation: 1 });
  write(dead.runDir, 'state-before.txt', '');
  write(repair.runDir, 'meta.json', '  { "status": "OK" }\r\n');
  await seedOwner(throwing, 121);
  await seedOwner(busy, 122);
  await seedOwner(live, 123);
  await seedOwner(unverified, 124);
  await seedOwner(repair, 125);
  await seedOwner(dead, 126);

  const gate = await tryAttemptGate({ ...busy, role: 'worker' });
  assert.equal(gate.gated, true);
  try {
    const untouched = [throwing.runDir, busy.runDir, live.runDir, unverified.runDir, repair.runDir, corrupt, done.runDir];
    const before = untouched.map(snapshot);
    const identityOptions = {
      kill: t.mock.fn((pid) => {
        if (pid === 121 || pid === 126) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
        assert.ok(pid === 123 || pid === 124, `unexpected owner probe for pid ${pid}`);
      }),
      probe: (pid) => pid === 123 ? Date.parse(startedAt) : null,
    };
    const currentTree = '';
    let legacyChanges;
    let outcome;
    const stdout = t.mock.method(process.stdout, 'write', () => true);
    const realNow = Date.now;
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(finishedAt) });
    // Keep on-disk timestamps deterministic and let a regressed blocking gate reach its deadline.
    const clock = t.mock.method(Date, 'now', realNow);
    const start = performance.now();
    try {
      legacyChanges = markAbandoned(legacyRoot, currentTree);
      outcome = await sweepAbandonedRuns(runsRoot, currentTree, {
        identityOptions,
        gateOptions: { timing: { waitMs: 5_000, retryMs: 100, answerTimeoutMs: 1_000 } },
      });
    } finally {
      clock.mock.restore();
      t.mock.timers.reset();
      stdout.mock.restore();
    }

    assert.ok(performance.now() - start < 4_000, 'busy gate must defer without waiting for release');
    assert.equal(stdout.mock.callCount(), 0, 'only attach can deliver the reply to stdout');
    assert.ok(Object.isFrozen(outcome));
    assert.deepEqual(outcome.changed, [...legacyChanges, { run: markedName('z-dead'), state: 'failed' }]);
    assert.deepEqual(legacyChanges, [{ run: 'legacy', state: 'abandoned' }, { run: 'legacy-repair', state: 'finished' }]);
    assert.deepEqual(snapshot(legacy), snapshot(path.join(legacyRoot, 'legacy')));
    assert.deepEqual(snapshot(repaired), snapshot(path.join(legacyRoot, 'legacy-repair')));
    assert.deepEqual(outcome.unresolved, [
      { run: markedName('a-throws'), outcome: 'unresolved', reason: 'External close requires an agent' },
      { run: markedName('b-busy'), outcome: 'deferred', reason: undefined },
      { run: markedName('c-live'), outcome: 'owner-alive', reason: undefined },
      { run: markedName('d-unverified'), outcome: 'unresolved', reason: 'identity-unverified' },
      { run: markedName('e-repair'), outcome: 'refused', reason: 'close-facts-missing' },
      { run: markedName('f-integrity'), outcome: 'unresolved', reason: 'marker: conflict' },
    ]);
    assert.deepEqual(untouched.map(snapshot), before);
    assert.deepEqual(identityOptions.kill.mock.calls.map(({ arguments: args }) => args),
      [[121, 0], [123, 0], [124, 0], [126, 0]]);
    assert.equal(readAttemptOwner(dead.runDir).value.generation, 2);
    const intent = readSettlementIntent(dead.runDir).value;
    const verdict = readJson(path.join(dead.runDir, 'meta.json'));
    const legacyReason = readJson(path.join(legacy, 'meta.json')).reason;
    assert.equal(verdict.reason, line(legacyReason, 300));
    assert.equal(verdict.agent, agent);
    assert.deepEqual(intent.verdict, verdict);
    assert.equal(readJson(path.join(dead.runDir, 'status.json')).state, intent.statusPatch.state);
    const action = orderDiagnosticMessage('next-action', { variant: 'fail-no-result' });
    assert.equal(read(dead.runDir, 'reply.txt'), `FAIL — ${verdict.reason}\n${action}\nRun: ${dead.runDir}\n`);
    assert.ok(fs.existsSync(path.join(dead.runDir, SETTLEMENT_SEAL_FILE)));
    assert.ok(fs.existsSync(path.join(dead.runDir, SETTLEMENT_FILE)));
  } finally {
    await gate.release();
  }
}));

test('the launcher awaits the sweep under the order claim before branch drift and the pass gate', () => {
  // Plan_60 D4c: a sweep outside the claim could race a worker admitting itself.
  const launcher = fs.readFileSync(new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url), 'utf8');
  const markers = [
    'const claim = await acquireOrderClaim(',
    'if (claim.busy) die(',
    '\n  try {',
    'await sweepAbandonedRuns(projectRunsRoot,',
    'const drift = abandonedBranchDrift(',
    'const gate = await passGate(',
    '\n  } finally {',
    'await claim.release();',
  ];
  let position = -1;
  for (const marker of markers) {
    const next = launcher.indexOf(marker, position + 1);
    assert.ok(next > position, `launcher ordering lost at ${marker}`);
    position = next;
  }
});

const noSnapshot = 'no current worktree snapshot was supplied, so no file list is available';
const noBaseline = 'the run has no state-before.txt, so no file list is available';
const unchanged = 'the current worktree has no files differing from state-before.txt';
const changedFile = 'the current worktree differs from state-before.txt in: file.txt';
const reason = (comparison) => 'runner process is dead, meta.json was not recorded; ' +
  `${comparison}. This comparison runs at the start of a later run, so its file list may ` +
  'include work made after the abandoned run and is not a definitive list of that run\'s work; ' +
  'post-run worktree state was not captured — its changes will enter the baseline of the next run';

// OW-144 D1 gives every candidate a baseline so a premature request is observable.
for (const kind of ['empty', 'finished', 'live', 'busy', 'unverified', 'repair', 'legacy repair', 'invalid agent']) {
  test(`sweep does not request a snapshot for ${kind}`, (t) => withTempTree('abandoned-sweep-no-capture-', async (root) => {
    const repoRoot = path.join(root, 'repo');
    const runsRoot = path.join(root, 'runs');
    fs.mkdirSync(runsRoot);
    const supplier = t.mock.fn(() => '');
    let gate;
    let changed = [];
    let unresolved = [];
    if (kind === 'legacy repair') {
      const dir = makeRun(runsRoot, 'legacy', { repo: repoRoot, pid: DEAD_PID });
      write(dir, 'state-before.txt', '');
      write(dir, 'meta.json', '{"status":"OK"}');
      changed = [{ run: 'legacy', state: 'finished' }];
    } else if (kind !== 'empty') {
      const attempt = markedRun(runsRoot, kind.replaceAll(' ', '-'), {
        repo: repoRoot, state: kind === 'finished' ? 'finished' : 'running',
        agent: kind === 'invalid agent' ? null : agent,
      });
      const run = path.basename(attempt.runDir);
      write(attempt.runDir, 'state-before.txt', '');
      await seedOwner(attempt, 123);
      if (kind === 'busy') {
        gate = await tryAttemptGate({ ...attempt, role: 'worker' });
        assert.equal(gate.gated, true);
        unresolved = [{ run, outcome: 'deferred', reason: undefined }];
      } else if (kind === 'live') {
        unresolved = [{ run, outcome: 'owner-alive', reason: undefined }];
      } else if (kind === 'unverified') {
        unresolved = [{ run, outcome: 'unresolved', reason: 'identity-unverified' }];
      } else if (kind === 'repair') {
        write(attempt.runDir, 'meta.json', '{"status":"OK"}');
        unresolved = [{ run, outcome: 'refused', reason: 'close-facts-missing' }];
      } else if (kind === 'invalid agent') {
        unresolved = [{ run, outcome: 'unresolved', reason: 'External close requires an agent' }];
      }
    }
    try {
      const identityOptions = {
        kill() { if (kind === 'invalid agent') throw Object.assign(new Error('departed'), { code: 'ESRCH' }); },
        probe: () => kind === 'live' ? Date.parse(startedAt) : null,
      };
      assert.deepEqual(await sweepAbandonedRuns(runsRoot, supplier, { repoRoot, identityOptions }), { changed, unresolved });
      assert.equal(supplier.mock.callCount(), 0);
    } finally {
      await gate?.release();
    }
  }));
}

for (const fails of [false, true]) {
  test(`mixed verdicts share one ${fails ? 'failed' : 'empty'} snapshot capture`, (t) =>
    withTempTree('abandoned-sweep-capture-', async (root) => {
      const repoRoot = path.join(root, 'repo');
      const legacy = ['a-legacy', 'b-legacy'].map((name) => makeRun(root, name, { repo: repoRoot, pid: DEAD_PID }));
      const marked = ['a-marked', 'b-marked'].map((name) => markedRun(root, name, { repo: repoRoot }));
      for (const dir of [...legacy, ...marked.map(({ runDir }) => runDir)]) write(dir, 'state-before.txt', '');
      for (const attempt of marked) await seedOwner(attempt, 123);
      const supplier = t.mock.fn(() => {
        if (fails) throw new Error('capture failed');
        return '';
      });
      const identityOptions = { kill() { throw Object.assign(new Error('departed'), { code: 'ESRCH' }); } };
      assert.deepEqual(await sweepAbandonedRuns(root, supplier, { repoRoot, identityOptions }), {
        changed: [...legacy.map((dir) => ({ run: path.basename(dir), state: 'abandoned' })),
          ...marked.map(({ runDir }) => ({ run: path.basename(runDir), state: 'failed' }))],
        unresolved: [],
      });
      assert.equal(supplier.mock.callCount(), 1);
      const expected = reason(fails ? noSnapshot : unchanged);
      for (const dir of legacy) assert.equal(readJson(path.join(dir, 'meta.json')).reason, expected);
      for (const { runDir } of marked) assert.equal(readJson(path.join(runDir, 'meta.json')).reason, line(expected, 300));
    }));
}

for (const [kind, baseline, provide, expected, calls] of [
  ['no baseline', false, true, noBaseline, 0],
  ['no supplier', true, false, noSnapshot, 0],
  ['no baseline and no supplier', false, false, noSnapshot, 0],
  ['different repository', true, true, noSnapshot, 0],
  ['missing repository', true, true, noSnapshot, 0],
  ['matching repository with alternate spelling', true, true, changedFile, 1],
]) {
  test(`sweep records the exact reason for ${kind}`, (t) => withTempTree('abandoned-sweep-repo-', async (root) => {
    const repoRoot = path.join(root, 'Repo');
    const alias = process.platform === 'win32' ? repoRoot.toUpperCase().replaceAll('\\', '/') : `${repoRoot}/.`;
    const repo = kind === 'different repository' ? path.join(root, 'Other') : kind === 'missing repository' ? undefined : alias;
    const runDir = makeRun(root, 'legacy', { repo, pid: DEAD_PID });
    const marked = markedRun(root, 'marked', { repo });
    await seedOwner(marked, 123);
    if (baseline) {
      for (const dir of [runDir, marked.runDir]) write(dir, 'state-before.txt', encodeSnapshot([]));
    }
    const supplier = t.mock.fn(() => encodeSnapshot([{ path: 'file.txt', state: '1\t0' }]));
    const readFileSync = fs.readFileSync;
    const reader = t.mock.method(fs, 'readFileSync', (file, ...args) => readFileSync(file, ...args));
    const identityOptions = { kill() { throw Object.assign(new Error('departed'), { code: 'ESRCH' }); } };
    assert.deepEqual(await sweepAbandonedRuns(root, provide ? supplier : undefined, { repoRoot, identityOptions }), {
      changed: [{ run: 'legacy', state: 'abandoned' }, { run: markedName('marked'), state: 'failed' }], unresolved: [],
    });
    assert.equal(supplier.mock.callCount(), calls);
    for (const dir of [runDir, marked.runDir]) {
      assert.equal(reader.mock.calls.filter(({ arguments: [file] }) => file === path.join(dir, 'scope-ignored.txt')).length, calls);
    }
    assert.equal(readJson(path.join(runDir, 'meta.json')).reason, reason(expected));
    assert.equal(readJson(path.join(marked.runDir, 'meta.json')).reason, line(reason(expected), 300));
  }));
}

test('one marked run with broken ignored-scope rows closes and leaves the next comparison intact', (t) =>
  withTempTree('abandoned-sweep-ignored-rows-', async (root) => {
    const repoRoot = path.join(root, 'repo');
    const broken = markedRun(root, 'a-broken', { repo: repoRoot });
    const next = markedRun(root, 'b-next', { repo: repoRoot });
    for (const attempt of [broken, next]) {
      write(attempt.runDir, 'state-before.txt', encodeSnapshot([]));
      await seedOwner(attempt, 123);
    }
    write(broken.runDir, 'scope-ignored.txt', '"broken row\n');
    const supplier = t.mock.fn(() => encodeSnapshot([{ path: 'file.txt', state: '1\t0' }]));
    const identityOptions = { kill() { throw Object.assign(new Error('departed'), { code: 'ESRCH' }); } };
    assert.deepEqual(await sweepAbandonedRuns(root, supplier, { repoRoot, identityOptions }), {
      changed: [broken, next].map(({ runDir }) => ({ run: path.basename(runDir), state: 'failed' })), unresolved: [],
    });
    assert.equal(supplier.mock.callCount(), 1);
    assert.equal(readJson(path.join(broken.runDir, 'meta.json')).reason, line(reason(noSnapshot), 300));
    assert.equal(readJson(path.join(next.runDir, 'meta.json')).reason, line(reason(changedFile), 300));
  }));
