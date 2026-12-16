/** Disposable launcher, worker and Codex session fixtures for OW-098 D27. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { firstStdoutReceiptDir, receiptRunId } from '../../src/home/lib/run-receipts.mjs';
import { RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { installFakeCodex } from './fake-codex.mjs';
import { orderInvocation } from './order-invocation.mjs';

const HOME_SOURCE = fileURLToPath(new URL('../../src/home', import.meta.url));
const WORKER_ENTRY = new URL('./recovery-subprocess-worker.mjs', import.meta.url);
const ORDER_ID = 'recovery-subprocess';
const WAIT_MS = 15_000;

// Keep the arbiter order and success payload aligned with arbiter-run.test.mjs.
const TASK = `## Question
Which option?

## Options
- a: Use A
- b: Use B

## Trigger
irreversible

## Position
a: Preserve the current behavior.

## Paths
- fixture.mjs
`;
const ARBITER_RESULT = {
  recommendation: { option_ids: ['a'], text: 'Use A.', mix_rationale: '' },
  rejected: [{ option_id: 'b', cost: 'It changes the current behavior.' }],
  residual_gaps: [{ option_id: 'a', gap: 'Documentation' }, { option_id: 'b', gap: 'Migration' }],
  strongest_counterargument: 'The rollout takes time.',
  pre_mortem: [{ scenario: 'The rollout stalls.', early_check: 'Read logs.' }],
  prior_advice_review: [],
  checks: [],
  probes: [],
};

function fakeCodexSource({ thread, readyFile, releaseFile, attemptsFile, probesFile }) {
  return `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const { thread, readyFile, releaseFile, attemptsFile, probesFile, result, waitMs } = ${JSON.stringify({
    thread, readyFile, releaseFile, attemptsFile, probesFile, result: ARBITER_RESULT, waitMs: WAIT_MS * 2,
  })};
const argv = process.argv.slice(2);
const log = (file, value) => fs.appendFileSync(file, JSON.stringify(value) + '\\n', 'utf8');
const event = (value) => console.log(JSON.stringify(value));
const readStatus = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
function rolloutFile(startedAt) {
  const day = new Date(startedAt);
  const sessionDir = path.join(process.env.CODEX_HOME, 'sessions', String(day.getFullYear()),
    String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
  const timestamp = startedAt.slice(0, 19).replaceAll(':', '-');
  return path.join(sessionDir, 'rollout-' + timestamp + '-' + thread + '.jsonl');
}
const marker = 'llm-bridge-sandbox-ok';
if (argv[0] === '--version' || argv[0] === 'login' || argv.includes(marker)) {
  log(probesFile, argv);
  console.log(argv.includes(marker) ? marker : argv[0] === 'login' ? 'Logged in' : 'codex-cli 0.0.0');
} else {
  assert.equal(argv[0], 'exec');
  const outputFlag = argv.findIndex((arg) => arg === '-o' || arg === '--output-last-message');
  assert.ok(outputFlag >= 0);
  const outputPath = argv[outputFlag + 1];
  const runDir = path.dirname(outputPath);
  const status = readStatus(runDir);
  log(attemptsFile, { argv, runDir, workerPid: status.runner_pid });
  for await (const chunk of process.stdin) {}
  event({ type: 'thread.started', thread_id: thread });
  event({ type: 'turn.started' });

  if (argv[1] === 'resume') {
    assert.equal(argv[2], thread);
    // Automatic recovery requires a fresh read-only witness in the original rollout.
    const parent = readStatus(path.join(path.dirname(runDir), status.resumed_from));
    const policy = argv.find((arg) => arg.startsWith('sandbox_mode='))?.split('=')[1];
    log(rolloutFile(parent.started_at), {
      timestamp: new Date().toISOString(), ordinal: 2, type: 'turn_context',
      payload: { sandbox_policy: { type: policy } },
    });
    fs.writeFileSync(outputPath, JSON.stringify(result), 'utf8');
    event({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
  } else {
    const rollout = rolloutFile(status.started_at);
    fs.mkdirSync(path.dirname(rollout), { recursive: true });
    log(rollout, {
      timestamp: new Date().toISOString(), ordinal: 1, type: 'session_meta', payload: { id: thread },
    });
    fs.writeFileSync(readyFile, '', { encoding: 'utf8', flag: 'wx' });
    const deadline = Date.now() + waitMs;
    while (!fs.existsSync(releaseFile)) {
      assert.ok(Date.now() < deadline, 'Timed out waiting for the test to release the parent');
      await delay(25);
    }
    console.error('D27 fixture parent failure');
    process.exitCode = 23;
  }
}
`;
}

function subprocessEnv({ root, home, runs, processHome, codexHome, bin }) {
  const system = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(systemroot|windir|comspec|pathext)$/i.test(name)));
  return {
    ...system,
    PATH: [bin, process.env.PATH].filter(Boolean).join(path.delimiter),
    HOME: processHome, USERPROFILE: processHome, APPDATA: processHome, LOCALAPPDATA: processHome,
    XDG_CONFIG_HOME: processHome, TMP: root, TEMP: root, TMPDIR: root,
    CODEX_HOME: codexHome,
    LLM_BRIDGE_HOME: home,
    LLM_BRIDGE_RUNS_ROOT: runs,
    GIT_CONFIG_GLOBAL: path.join(processHome, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: root,
  };
}

async function waitForFile(file, description) {
  const deadline = Date.now() + WAIT_MS;
  while (!fs.existsSync(file)) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await delay(25);
  }
}

export function readJson(dir, file) {
  return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
}

function readLog(file) {
  return fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
}

export async function runRecoveryScenario({ injectEligibility, settlementMarking, afterParentReady }) {
  assert.equal(typeof injectEligibility, 'boolean');
  assert.equal(typeof settlementMarking, 'boolean');
  const root = makeTempTree('recovery-subprocess-');
  const profile = makeAccountProfile();
  const home = path.join(root, 'home');
  const runs = path.join(root, 'runs');
  const repo = path.join(root, 'repo');
  const processHome = path.join(root, 'profile');
  const codexHome = path.join(processHome, '.codex');
  for (const dir of [repo, runs, processHome, codexHome]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(repo, 'fixture.mjs'), 'export {};\n', 'utf8');
  fs.cpSync(HOME_SOURCE, home, { recursive: true });
  fs.copyFileSync(new URL('../../package.json', import.meta.url), path.join(home, 'package.json'));
  const configFile = path.join(home, 'config.json');
  const setSettlementMarking = (value) => {
    fs.writeFileSync(configFile, JSON.stringify({ settlementMarking: value, budgets: { arbiter: 1 } }), 'utf8');
  };
  setSettlementMarking(settlementMarking);

  // Preserve the launcher bootstrap and put the fixture at the exact entry it spawns.
  const workerEntry = path.join(home, 'lib', 'run-codex.mjs');
  const launcherEntry = path.join(home, 'lib', 'run-codex-launcher.mjs');
  fs.renameSync(workerEntry, launcherEntry);
  fs.writeFileSync(workerEntry,
    `${fs.readFileSync(WORKER_ENTRY, 'utf8')}\nawait runWorker({ injectEligibility: ${JSON.stringify(injectEligibility)} });\n`,
    'utf8');

  const thread = randomUUID();
  const readyFile = path.join(root, 'parent-ready');
  const releaseFile = path.join(root, 'release-parent');
  const attemptsFile = path.join(root, 'attempts.jsonl');
  const probesFile = path.join(root, 'probes.jsonl');
  const bin = installFakeCodex(root, fakeCodexSource({ thread, readyFile, releaseFile, attemptsFile, probesFile }));
  const env = subprocessEnv({ root, home, runs, processHome, codexHome, bin });
  const { argv } = orderInvocation({
    agent: 'codex-arbiter', dir: root, task: TASK,
    order: { repository: repo, slug: ORDER_ID, 'order id': ORDER_ID },
  });
  const launch = spawnSync(process.execPath, isolatedNodeArgs(profile, [launcherEntry, ...argv]), {
    cwd: repo, env, input: '', encoding: 'utf8', timeout: WAIT_MS, windowsHide: true,
  });
  let parentDir;
  let announcedWorkerPid;
  try {
    assert.ifError(launch.error);
    assert.equal(launch.status, 0, launch.stderr || launch.stdout);
    const line = launch.stdout.split(/\r?\n/).find((part) => part.startsWith('RUN='));
    const dir = firstStdoutReceiptDir(line);
    assert.ok(dir, launch.stdout);
    assert.equal(path.dirname(path.dirname(dir)), runs, 'Launcher must use the disposable runs root');
    parentDir = dir;
    const { runId } = readJson(parentDir, RUN_ID_FILE);
    assert.equal(line, `RUN=${parentDir} order-id=${ORDER_ID} run-id=${runId}`, launch.stdout);
    assert.equal(receiptRunId(line), runId);
    const started = /^STARTED .* worker-pid=(\d+)\r?$/m.exec(launch.stdout);
    assert.ok(started, launch.stdout);
    announcedWorkerPid = Number(started[1]);
    await waitForFile(readyFile, 'the first Codex invocation');
    assert.equal(readJson(parentDir, 'status.json').state, 'running');
    assert.equal(readJson(parentDir, 'env.json').settlementMarking, settlementMarking);
    const order = readJson(parentDir, 'worker.json');
    assert.equal(order.agent, 'codex-arbiter');
    assert.equal(order.phase, 'default');
    assert.equal(order.budget_minutes, 1, 'Launcher must read the disposable config');
    assert.equal(order.recovery_policy.enabled, false);
    const budget = order.recovery_policy.budget_ms;
    assert.ok(Number.isInteger(budget) && budget > 0, 'Registry must supply a positive recovery budget');
    await afterParentReady?.({ parentDir, setSettlementMarking });
  } finally {
    fs.writeFileSync(releaseFile, '', 'utf8');
    if (parentDir) {
      await waitForFile(path.join(parentDir, 'fixture-worker-exit.json'), 'the detached worker to exit');
    }
  }
  return {
    parentDir, thread, launcherPid: launch.pid, announcedWorkerPid,
    workerExit: readJson(parentDir, 'fixture-worker-exit.json'),
    attempts: readLog(attemptsFile), probes: readLog(probesFile),
  };
}
