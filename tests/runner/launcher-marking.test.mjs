/** Guards OW-098 D25 at the launcher's run-folder reservation boundary. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ATTEMPT_OWNER_FILE } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE } from '../../src/home/lib/meta/run-registration-record.mjs';
import { firstStdoutReceiptDir, receiptRunId } from '../../src/home/lib/run-receipts.mjs';
import { attemptGateAddress } from '../../src/home/lib/runner/attempt-gate.mjs';
import { codexArgs, runProfile } from '../../src/home/lib/runner/codex-args.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { newRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { loadRunEnv } from '../../src/home/lib/runner/run-env.mjs';
import { settlementCapability } from '../../src/home/lib/runner/settlement-capability.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';
import { mockedLauncher } from './pre-start-fixtures.mjs';

const LAUNCHER = new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url).href;
const PREFLIGHT = new URL('../../src/home/lib/runner/preflight.mjs', import.meta.url).href;
const RECEIPTS_MODULE = new URL('../../src/home/lib/run-receipts.mjs', import.meta.url).href;
const RUN_ENV_URL = new URL('../../src/home/lib/runner/run-env.mjs', import.meta.url).href;
const ORDER_ID = 'launcher-marking';
const PINNED = 'fixture-pinned';
const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

function fixture(config) {
  const root = makeTempTree('launcher-marking-');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codex-home');
  const runs = path.join(root, 'runs');
  for (const dir of [repo, home, codexHome]) fs.mkdirSync(dir);
  const configFile = path.join(home, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify(config), 'utf8');
  return {
    root, repo, runs, configFile, codexHome,
    env: { LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: runs, CODEX_HOME: codexHome, GIT_CEILING_DIRECTORIES: root },
  };
}

function markingSupported(t, { root }) {
  if (attemptGateAddress(root, newRunId()) === null) {
    t.skip(`The attempt gate has no address on ${process.platform}`);
    return false;
  }
  const capability = settlementCapability({ runDir: root, platform: process.platform });
  if (!capability.supported) t.skip(`The test volume cannot mark attempts (${capability.reason})`);
  return capability.supported;
}

function launch(tree, { afterPreflight, marked = false, refuse = false, rejectLink = false,
  changeProfileAfterRegistration = false, resume } = {}) {
  const { argv } = orderInvocation({
    agent: 'codex-scout', dir: tree.root, order: { repository: tree.repo, 'order id': ORDER_ID,
      ...(resume ? { resume: `${resume} — Finish the stopped attempt.` } : {}) },
    questions: resume ? undefined : ['What is in this fixture?'],
  });
  // D25 applies config edits made while waiting for admission. Wrap the real preflight so the
  // change can land after admission without racing a sleep or adding a production test hook.
  const preflight = afterPreflight === undefined ? '' : `
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './preflight.mjs' && context.parentURL === ${JSON.stringify(LAUNCHER)}) {
      return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(`
import fs from 'node:fs';
import { preflightRefusal as original } from ${JSON.stringify(PREFLIGHT)};
export * from ${JSON.stringify(PREFLIGHT)};
export function preflightRefusal(input) {
  const refusal = original(input);
  const file = ${JSON.stringify(tree.configFile)};
  const replacement = ${JSON.stringify(afterPreflight)};
  if (replacement === null) {
    const readFile = fs.readFileSync;
    fs.readFileSync = (name, ...args) => {
      if (name === file) throw Object.assign(new Error('fixture config is unreadable'), { code: 'EACCES' });
      return readFile(name, ...args);
    };
  } else {
    fs.writeFileSync(file, replacement, 'utf8');
  }
  return refusal;
}
`)}), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
`;
  // The RUN receipt precedes handoff, which advances the generation even with a fake worker.
  const startupOwner = marked ? `
const { firstStdoutReceiptDir } = await import(${JSON.stringify(RECEIPTS_MODULE)});
const runEnvironment = await import(${JSON.stringify(RUN_ENV_URL)});
const clone = globalThis.structuredClone;
let launchEnv;
if (${changeProfileAfterRegistration}) {
  globalThis.structuredClone = (value, ...rest) => {
    const copy = clone(value, ...rest);
    if (value === runEnvironment.RUN_ENV) launchEnv = copy;
    return copy;
  };
}
const log = console.log;
console.log = (line, ...rest) => {
  if (typeof line === 'string' && line.startsWith('RUN=')) {
    const dir = firstStdoutReceiptDir(line);
    const attempt = JSON.parse(fs.readFileSync(path.join(dir, ${JSON.stringify(ATTEMPT_OWNER_FILE)}), 'utf8'));
    assert.equal(attempt.generation, 1);
    assert.deepEqual(attempt.owner, { role: 'launcher', pid: process.pid, processStartedAt: performance.timeOrigin });
    assert.equal(attempt.handoff, null);
    // OW-074 D3: force a different model if snapshot assembly resolves from either config.
    if (${changeProfileAfterRegistration}) {
      runEnvironment.RUN_ENV.models.scout.model = 'changed-after-registration';
      assert.ok(launchEnv);
      launchEnv.models.scout.model = 'changed-after-registration';
    }
  }
  log(line, ...rest);
};
` : '';
  const linkFailure = rejectLink ? `
const link = fs.linkSync;
let probes = 0;
fs.linkSync = (source, target) => {
  if (!path.basename(source).startsWith('.settlement-probe-')) return link(source, target);
  probes += 1;
  throw Object.assign(new Error('fixture volume rejects hard links'), { code: 'EPERM' });
};
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (args.includes('--worker')) assert.equal(probes, 1);
  return spawn(command, args, options);
};
` : '';
  return mockedLauncher(`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
${launcherProcessMocks({ worker: refuse ? 'forbidden' : 'spawn', probe: 'marker' })}
${preflight}
${startupOwner}
${linkFailure}
`, argv, tree.env, tree.repo);
}

function startedRun(output) {
  assert.equal(output.status, EXIT.OK, output.stderr || output.stdout || output.error?.message);
  const line = output.stdout.split(/\r?\n/).find((part) => part.startsWith('RUN='));
  const dir = firstStdoutReceiptDir(line);
  assert.ok(dir, output.stdout);
  const { runId } = read(dir, RUN_ID_FILE);
  assert.equal(line, `RUN=${dir} order-id=${ORDER_ID} run-id=${runId}`, output.stdout);
  assert.equal(receiptRunId(line), runId);
  return { dir, status: read(dir, 'status.json'), worker: read(dir, 'worker.json') };
}

function assertMarked({ dir, status, worker }, model, source) {
  const registration = read(dir, RUN_REGISTRATION_FILE);
  assert.equal(status.settlement_generation, 1);
  assert.equal(registration.orderId, ORDER_ID);
  assert.equal(registration.phase, worker.phase);
  assert.equal(registration.agent, worker.agent);
  assert.equal(registration.requestedModel, model);
  assert.equal(registration.requestedModelSource, source);
  assert.equal(registration.requestedModel, worker.profile.model || null);
  assert.equal(registration.requestedModelSource, worker.profile.model_source);
  assert.equal(worker.args.filter((arg) => arg === '-m').length, model === null ? 0 : 1);
  if (model === null) assert.equal(worker.args.includes('-m'), false);
  else assert.equal(worker.args[worker.args.indexOf('-m') + 1], model);
}

function assertUnmarked({ dir, status, worker }) {
  assert.equal(fs.existsSync(path.join(dir, RUN_REGISTRATION_FILE)), false);
  assert.equal(fs.existsSync(path.join(dir, ATTEMPT_OWNER_FILE)), false);
  assert.equal(Object.hasOwn(status, 'settlement_generation'), false);
  assert.equal(Object.hasOwn(worker, 'handoff_token'), false);
}

test('marking on records the unpinned worker profile and a generation-one launcher owner', (t) => {
  const tree = fixture({ settlementMarking: true });
  if (!markingSupported(t, tree)) return;
  assertMarked(startedRun(launch(tree, { marked: true })), null, 'codex default');
});

for (const [label, config] of [['false', { settlementMarking: false }], ['absent', {}]]) {
  test(`marking ${label} keeps the legacy registration and argv`, () => {
    const run = startedRun(launch(fixture(config)));
    assertUnmarked(run);
    assert.equal(read(run.dir, 'env.json').settlementMarking, false);
    assert.ok(!run.worker.args.includes('settlementMarking'));
  });
}

test('enabling marking after admission uses the profile and execution environment selected at startup', (t) => {
  const tree = fixture({ settlementMarking: false, models: { scout: { model: PINNED } } });
  if (!markingSupported(t, tree)) return;
  const afterPreflight = JSON.stringify({ settlementMarking: true, hooks: true, models: { scout: { model: 'edited' } } });
  const run = startedRun(launch(tree, { afterPreflight, marked: true, changeProfileAfterRegistration: true }));
  assertMarked(run, PINNED, 'config');
  const env = read(run.dir, 'env.json');
  assert.equal(env.settlementMarking, false);
  assert.equal(env.hooks, false);
  assert.ok(run.worker.args.some((arg, index, args) => arg === '--disable' && args[index + 1] === 'hooks'));
});

test('a marked manual resume records and replays the stopped worker profile', (t) => {
  const tree = fixture({ models: { scout: { model: PINNED } } });
  if (!markingSupported(t, tree)) return;
  const original = startedRun(launch(tree));
  const thread = '01234567-89ab-4cde-8f01-23456789abcd';
  const stoppedAt = new Date().toISOString();
  const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), `${JSON.stringify(data)}\n`, 'utf8');
  write(original.dir, 'status.json', { ...original.status, state: 'finished', pid: null, finished_at: stoppedAt });
  write(original.dir, 'meta.json', {
    agent: original.status.agent, phase: original.status.phase, status: 'FAIL', result_ok: false,
    session_id: thread, situation: { kind: 'silent-stall-candidate' },
    stop: { trigger: 'deadline', tree_stop: { state: 'stopped' },
      session: { state: 'observed', last_record_at: stoppedAt } },
  });
  write(original.dir, 'events.jsonl', { type: 'thread.started', thread_id: thread });
  const started = new Date(original.status.started_at);
  const pad = (number) => String(number).padStart(2, '0');
  const sessions = path.join(tree.codexHome, 'sessions', String(started.getFullYear()),
    pad(started.getMonth() + 1), pad(started.getDate()));
  fs.mkdirSync(sessions, { recursive: true });
  write(sessions, `rollout-${original.status.started_at.slice(0, 19).replaceAll(':', '-')}-${thread}.jsonl`,
    { timestamp: stoppedAt, ordinal: 1, type: 'session_meta', payload: { id: thread } });
  fs.writeFileSync(tree.configFile, JSON.stringify({
    settlementMarking: true, models: { scout: { model: 'current-model' } },
  }), 'utf8');

  const run = startedRun(launch(tree, { resume: path.basename(original.dir), marked: true }));
  assertMarked(run, PINNED, 'config');
  assert.deepEqual(run.worker.profile, original.worker.profile);
  assert.deepEqual(run.worker.args.slice(0, 3), ['exec', 'resume', thread]);
});

test('disabling marking after admission leaves the next run unmarked', (t) => {
  const tree = fixture({ settlementMarking: true });
  if (!markingSupported(t, tree)) return;
  assertUnmarked(startedRun(launch(tree, { afterPreflight: '{"settlementMarking":false}' })));
});

test('marking on continues unmarked when the volume rejects hard links', (t) => {
  const tree = fixture({ settlementMarking: true });
  if (!markingSupported(t, tree)) return;
  assertUnmarked(startedRun(launch(tree, { rejectLink: true })));
});

for (const [label, afterPreflight, diagnostic] of [
  ['non-boolean switch', '{"settlementMarking":"true"}', /settlementMarking.*must be true or false/],
  ['malformed JSON', '{"settlementMarking":', /cannot be parsed as JSON/],
  ['unreadable config', null, /cannot be read \(EACCES\)/],
]) {
  test(`a late ${label} refuses the launch before reservation`, () => {
    const tree = fixture({ settlementMarking: false });
    const output = launch(tree, { afterPreflight, refuse: true });
    const reply = output.stdout + output.stderr;
    assert.equal(output.status, EXIT.FAIL, reply || output.error?.message);
    assert.match(reply, diagnostic);
    assert.match(reply, /The run folder was not created/);
    assert.doesNotMatch(reply, /^RUN=/m);
    assert.deepEqual(fs.readdirSync(tree.runs, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.parentPath !== tree.runs), []);
  });
}

test('codexArgs uses the supplied profile and refuses three-argument callers', () => {
  loadRunEnv();
  const opts = { agent: 'codex-scout', repo: process.cwd(), models: { scout: { model: 'fixture-other' } } };
  const profile = runProfile({ ...opts, models: { scout: { model: PINNED } } });
  assert.throws(() => codexArgs(opts, opts.repo, false), {
    name: 'TypeError', message: /fresh launch requires a resolved profile/i,
  });
  const original = codexArgs(opts, opts.repo, false, runProfile(opts));
  const selected = codexArgs(opts, opts.repo, false, profile);
  assert.deepEqual(selected, original.map((arg) => arg === 'fixture-other' ? PINNED : arg));
  assert.ok(original.includes('fixture-other'));
});
