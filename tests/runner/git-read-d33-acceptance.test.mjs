/**
 * Plan_85 D33: a git-read key copied into Codex's own session log is refused before Git once its launch is
 * retired, expired or replaced by a resumed child's fresh key; D36 keeps live delivery off until slice 3.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import { parseJsonText, readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { directoryDigest } from '../../src/home/lib/kernel-lock.mjs';
import { GIT_READ_PROTOCOL, gitReadRegistryDir, tokenKey } from '../../src/home/lib/runner/git-binding.mjs';
import { inheritGitReadGrant } from '../../src/home/lib/runner/git-read-inherit.mjs';
import { gitReadAttemptNotice } from '../../src/home/lib/runner/git-read-prompt.mjs';
import {
  GIT_READ_EXPIRY_GRACE_MINUTES,
  publishGitReadBinding,
} from '../../src/home/lib/runner/git-read-publish.mjs';
import { markLaunchRetiring } from '../../src/home/lib/runner/git-read-retire-marker.mjs';
import { retireRunGitRead } from '../../src/home/lib/runner/git-read-retire-run.mjs';
import { gitRead } from '../../src/home/lib/runner/git-read.mjs';
import { GIT_READ_KEY_DELIVERY, startGitRead } from '../../src/home/lib/runner/worker-git-read.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { NOW, refused } from './git-binding-fixture.mjs';

const MINUTE = 60_000;
const BUDGET_MINUTES = 5;
const GRANT = {
  paths: { kind: 'listed', list: ['source.mjs'] },
  operations: ['status', 'diff-head'],
  target: { kind: 'uncommitted' },
  history: null,
};

function publishRun({ homeRoot, grant, startedAt, budgetMinutes }) {
  const runDir = makeTempTree('d33-run-');
  const stateDir = path.join(homeRoot, 'state');
  const { launchId, digest, recordFile, expiresAt } = publishGitReadBinding({
    runDir, homeRoot, agent: 'codex-review', phase: null, repoRoot: homeRoot,
    grant, budgetMinutes, now: startedAt,
  });
  const order = {
    agent: 'codex-review',
    repo: homeRoot,
    git_read: { launch_id: launchId, digest, record_file: recordFile, expires_at: expiresAt },
  };
  fs.writeFileSync(path.join(runDir, 'worker.json'), JSON.stringify(order), 'utf8');
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({ state: 'running', pid: process.pid }), 'utf8');
  return { homeRoot, stateDir, runDir, order, recordFile, launchId, digest, now: () => startedAt };
}

async function activate(t, run) {
  const binding = await startGitRead(run);
  t.after(binding.finish);
  return binding;
}

function extractKey(text, pattern) {
  const key = pattern.exec(text)?.[1];
  assert.match(key ?? '', /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
  return key;
}

function rolloutKeys(token) {
  const codexHome = makeTempTree('d33-codex-home-');
  const file = path.join(codexHome, 'rollout-d33.jsonl');
  const entries = [
    { type: 'user_message', text: `Review the change.${gitReadAttemptNotice('review', token)}` },
    { type: 'shell_command', command: `llm-bridge git-read status --binding ${token}` },
  ];
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
  const [prompt, shell] = fs.readFileSync(file, 'utf8').trimEnd().split('\n')
    .map((line) => parseJsonText(file, line));
  return [
    ['prompt', extractKey(prompt.text, /The git-read key for this attempt is (\S+?)\./)],
    ['shell command', extractKey(shell.command, /^llm-bridge git-read status --binding (\S+)$/)],
  ];
}

async function loggedRun(t, startedAt) {
  const run = publishRun({
    homeRoot: makeTempTree('d33-home-'), grant: GRANT, startedAt, budgetMinutes: BUDGET_MINUTES,
  });
  const { token, finish } = await activate(t, run);
  return { ...run, keys: rolloutKeys(token), finish };
}

function registrationPath(run) {
  const [[, token]] = run.keys;
  return path.join(gitReadRegistryDir(run.stateDir), `${tokenKey(token)}.json`);
}

function readStatus(t, run, token, now) {
  const evidence = t.mock.fn(() => ({ ok: true, output: 'status evidence' }));
  const result = gitRead({
    stateDir: run.stateDir, token, expectedHomeId: directoryDigest(run.homeRoot),
    now, cwd: run.homeRoot, operation: 'status', evidence,
  });
  return { result, calls: evidence.mock.callCount() };
}

function assertAccepted(t, run, token, now, source) {
  const { result, calls } = readStatus(t, run, token, now);
  assert.deepEqual(result, {
    ok: true, operation: 'status', output: 'status evidence',
    receipt: { launchId: run.launchId, digest: run.digest, protocolVersion: GIT_READ_PROTOCOL },
  }, source);
  assert.equal(calls, 1, source);
}

function assertRefused(t, run, now, reason) {
  for (const [source, token] of run.keys) {
    const { result, calls } = readStatus(t, run, token, now);
    assert.deepEqual(result, { ...refused(reason), operation: 'status' }, source);
    assert.equal(calls, 0, source);
  }
}

function refreshHeartbeat(run, now) {
  const file = path.join(run.runDir, HEARTBEAT_FILE);
  fs.writeFileSync(file, `${now.getTime()}\n`, 'utf8');
  fs.utimesSync(file, now, now);
}

test('D33 admits each rollout copy through gitRead while the run is live', async (t) => {
  const run = await loggedRun(t, NOW);
  for (const [source, token] of run.keys) assertAccepted(t, run, token, NOW, source);
});

const retirementCases = [
  ['normal finish', (run) => run.finish(), 'unknown-binding'],
  ['stop or sweep', async (run) => {
    assert.deepEqual(await retireRunGitRead(run.runDir, run), { retired: true });
  }, 'unknown-binding'],
  ['the crash marker alone', ({ stateDir, launchId }) => {
    markLaunchRetiring({ stateDir, launchId, now: NOW });
  }, 'retired-binding'],
];

for (const [label, retire, reason] of retirementCases) {
  test(`D33 refuses both rollout copies before Git after ${label}`, async (t) => {
    const run = await loggedRun(t, NOW);
    for (const [source, token] of run.keys) assertAccepted(t, run, token, NOW, source);
    await retire(run);
    assertRefused(t, run, NOW, reason);
  });
}

test('D33 expires both rollout copies despite live activity, heartbeats and repeated lookups', async (t) => {
  // D33 must hold even when the heartbeat at the simulated deadline is fresh in wall-clock time.
  const lifetime = (BUDGET_MINUTES + GIT_READ_EXPIRY_GRACE_MINUTES) * MINUTE;
  const run = await loggedRun(t, new Date(Date.now() - lifetime));
  const { expiresAt } = readJsonFileSync(run.recordFile);
  const deadline = Date.parse(expiresAt);
  const justBefore = new Date(deadline - 1);
  refreshHeartbeat(run, justBefore);
  for (const [source, token] of run.keys) assertAccepted(t, run, token, justBefore, source);

  assertRefused(t, run, new Date(deadline), 'expired-binding');
  const justAfter = new Date(deadline + 1);
  refreshHeartbeat(run, justAfter);
  assertRefused(t, run, justAfter, 'expired-binding');
  assertRefused(t, run, new Date(deadline + MINUTE), 'expired-binding');
  assert.equal(readJsonFileSync(run.recordFile).expiresAt, expiresAt);
  assert.equal(readJsonFileSync(registrationPath(run)).expiresAt, expiresAt);
});

test('D33 accepts the fresh resume key and refuses both copies from the parent rollout', async (t) => {
  const parent = await loggedRun(t, NOW);
  const parentActivity = new Date(NOW.getTime() + 3 * MINUTE);
  refreshHeartbeat(parent, parentActivity);
  for (const [source, token] of parent.keys) assertAccepted(t, parent, token, parentActivity, source);

  // D33 requires the tombstone to win even if an old registration survives cleanup.
  const registration = registrationPath(parent);
  const savedRegistration = fs.readFileSync(registration, 'utf8');
  await parent.finish();
  fs.writeFileSync(registration, savedRegistration, 'utf8');

  const { grant, parentLaunchId } = inheritGitReadGrant(parent.runDir);
  assert.equal(parentLaunchId, parent.launchId);
  assert.deepEqual(grant, GRANT);
  const startedAt = new Date(NOW.getTime() + 4 * MINUTE);
  const budgetMinutes = 3;
  const child = publishRun({ homeRoot: parent.homeRoot, grant, startedAt, budgetMinutes });
  const { token } = await activate(t, child);
  for (const [, parentKey] of parent.keys) assert.notEqual(token, parentKey);
  assertAccepted(t, child, token, startedAt, 'child key');
  assertRefused(t, parent, startedAt, 'retired-binding');

  const expectedExpiry = new Date(
    startedAt.getTime() + (budgetMinutes + GIT_READ_EXPIRY_GRACE_MINUTES) * MINUTE,
  );
  assert.equal(readJsonFileSync(child.recordFile).expiresAt, expectedExpiry.toISOString());
});

test('D33 publishes budget plus grace or a fixed 240-minute cap without a budget', () => {
  const homeRoot = makeTempTree('d33-expiry-home-');
  const budgeted = publishRun({ homeRoot, grant: GRANT, startedAt: NOW, budgetMinutes: BUDGET_MINUTES });
  const unbudgeted = publishRun({ homeRoot, grant: GRANT, startedAt: NOW });
  assert.equal(readJsonFileSync(budgeted.recordFile).expiresAt,
    new Date(NOW.getTime() + (BUDGET_MINUTES + GIT_READ_EXPIRY_GRACE_MINUTES) * MINUTE).toISOString());
  assert.equal(readJsonFileSync(unbudgeted.recordFile).expiresAt,
    new Date(NOW.getTime() + 240 * MINUTE).toISOString());
});

test('D36 keeps Git-read key delivery off until slice 3', () => {
  assert.equal(GIT_READ_KEY_DELIVERY, false,
    'Git-read key delivery switches on together with the llm-bridge git-read command in slice 3');
});
