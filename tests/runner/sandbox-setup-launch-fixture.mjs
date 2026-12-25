/** Runs the launcher against an isolated Windows account and the suite's fake Codex. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSandboxSetupRoot } from '../../src/home/lib/brand-home.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { resolveProjectRunsDir } from '../../src/home/lib/runner/project-dir.mjs';
import { SANDBOX_PROBE_MARKER } from '../../src/home/lib/runner/sandbox-probe.mjs';
import { sandboxSetupIdentity, sandboxSetupKey } from '../../src/home/lib/runner/sandbox-setup-identity.mjs';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';

const ENTRY = new URL('../../src/home/lib/run-codex.mjs', import.meta.url).href;
const WINDOWS = { skip: process.platform !== 'win32' && 'The fake codex.cmd and account lock are Windows fixtures.' };
const READY = ['--version', 'login'];
const ALIVE = ['sandbox', 'sandbox'];
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const FINALIZATION_WARNING =
  'The run was admitted, but the shared sandbox setup record could not be finalized: fixture denied finalization';

function fixture(t) {
  const root = makeTempTree('sandbox-deferral-');
  const profile = makeAccountProfile();
  const bin = path.join(root, 'bin');
  const script = path.join(bin, 'codex.mjs');
  const home = path.join(profile, 'bridge-home');
  const codexHome = path.join(profile, 'codex-home');
  const config = path.join(home, 'config.json');
  const runsRoot = path.join(root, 'runs');
  const trace = path.join(root, 'codex-calls.jsonl');
  for (const dir of [bin, home, codexHome]) fs.mkdirSync(dir);
  fs.writeFileSync(config, '{}\n', 'utf8');
  const setupMarker = path.join(codexHome, '.sandbox', 'setup_marker.json');
  const sandboxUsers = path.join(codexHome, '.sandbox-secrets', 'sandbox_users.json');
  for (const file of [setupMarker, sandboxUsers]) {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{}\n', 'utf8');
  }

  fs.writeFileSync(script, `
import fs from 'node:fs';
const args = process.argv.slice(2);
const scenario = process.env.FIXTURE_SANDBOX;
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\\n', 'utf8');
switch (args[0]) {
  case '--version': console.log(process.env.FIXTURE_CODEX_VERSION); break;
  case 'login': console.log('Logged in using ChatGPT'); break;
  case 'sandbox':
    if (scenario === 'timeout') {
      // Outlast the probe deadline, with a backstop if its tree kill regresses.
      await new Promise((resolve) => setTimeout(resolve, 3500));
    } else if (scenario === 'dead') {
      console.error('windows sandbox failed: helper_unknown_error: apply deny-read ACLs');
      process.exitCode = 1;
    } else if (scenario === 'inconclusive') {
      process.exitCode = 2;
    } else if (args.includes('powershell.exe')) {
      console.log('llm-bridge-sandbox-pythonutf8=1');
      console.log('1');
      console.log('fixture-python.exe');
    } else {
      if (scenario === 'broken-marking') {
        fs.writeFileSync(${JSON.stringify(config)}, '{"settlementMarking":"broken"}', 'utf8');
      }
      console.log(${JSON.stringify(SANDBOX_PROBE_MARKER)});
    }
    break;
  default: process.exitCode = 90;
}
`, 'utf8');
  const nodeCommand = [process.execPath, ...isolatedNodeArgs(profile, [script])]
    .map((arg) => '"' + arg.replaceAll('%', '%%') + '"').join(' ');
  fs.writeFileSync(path.join(bin, 'codex.cmd'), `@echo off\r\n${nodeCommand} %*\r\n`, 'utf8');
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !['PATH', 'CODEX_HOME', 'LLM_BRIDGE_HOME', 'LLM_BRIDGE_RUNS_ROOT'].includes(key.toUpperCase())));
  const env = {
    ...inherited, PATH: [bin, process.env.PATH].filter(Boolean).join(path.delimiter),
    CODEX_HOME: codexHome, LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: runsRoot,
  };
  const recordRoot = resolveSandboxSetupRoot({ userHomedir: profile });
  const key = sandboxSetupKey(sandboxSetupIdentity({ env }));
  const record = path.join(recordRoot, `${key}.json`);

  function repository(name) {
    const repo = path.join(root, name);
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'existing.mjs'), 'export default 1;\n', 'utf8');
    return { repo, project: resolveProjectRunsDir(runsRoot, repo).dir, orderId: name };
  }

  t.after(() => removeTempTree(root));
  return { env, profile, config, record, recordRoot, setupMarker, trace, repository, ...repository('first-order') };
}

function invocation(tree, {
  scenario = 'alive', holdRegistration = false, observeContention = false,
  claimElapsedMs = 0, setupElapsedSteps = [], startupBudgetMs, probeElapsedMs = 0,
  agent = 'codex-build', version = 'codex-cli 0.154.0', task = 'Check the fixture file.',
} = {}) {
  const build = agent === 'codex-build';
  const { argv } = orderInvocation({
    agent,
    order: {
      repository: tree.repo, 'order id': tree.orderId, slug: tree.orderId, ...(build ? { scope: 'existing.mjs' } : {}),
    },
    advice: build ? 'mechanical' : undefined,
    questions: build ? undefined : ['What does the fixture export?'],
    task, dir: tree.repo,
  });
  // Use the real probe's deadline parameter, and pause the first contender only after its probe.
  const wrappers = {};
  if (scenario === 'timeout') {
    wrappers['./sandbox-probe.mjs'] = `
import { probeSandbox as probe } from ORIGINAL_URL;
export * from ORIGINAL_URL;
export const probeSandbox = (options) => probe({ ...options, timeoutMs: 2000 });
`;
  }
  if (scenario === 'no-witness') {
    // Exercise missing evidence separately from the explicit no-Python witness, which can be reused.
    wrappers['./sandbox-probe.mjs'] = `
import { probeSandbox as probe } from ORIGINAL_URL;
export * from ORIGINAL_URL;
export async function probeSandbox(options) {
  const { witness, ...result } = await probe(options);
  return result;
}
`;
  }
  if (probeElapsedMs) {
    wrappers['./sandbox-probe.mjs'] = `
import { performance } from 'node:perf_hooks';
import { probeSandbox as probe } from ORIGINAL_URL;
import { spawnCaptured } from ${JSON.stringify(new URL('../../src/home/lib/runner/codex-cmd.mjs', import.meta.url).href)};
export * from ORIGINAL_URL;
export const probeSandbox = (options) => probe({
  ...options,
  async run(...args) {
    const result = await spawnCaptured(...args);
    const now = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => now() + ${probeElapsedMs}, configurable: true });
    return result;
  },
});
`;
  }
  if (holdRegistration) {
    wrappers['./run-registration.mjs'] = `
import { registerAttempt as register } from ORIGINAL_URL;
export * from ORIGINAL_URL;
export async function registerAttempt(options) {
  const proceed = new Promise((resolve) => process.once('message', resolve));
  process.send('registering');
  await proceed;
  return register(options);
}
`;
  }
  if (startupBudgetMs !== undefined) {
    wrappers['./startup-timing.mjs'] = `
import { startStartupDeadline as start } from ORIGINAL_URL;
export * from ORIGINAL_URL;
export const startStartupDeadline = () => start({ inheritedMs: ${startupBudgetMs} });
`;
  }
  const source = `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
${launcherProcessMocks({ worker: 'spawn', probe: 'real', workerPid: 'parent' })}
if (${scenario === 'finalize-failed'}) {
  const spawn = childProcess.spawn;
  childProcess.spawn = (command, args, options) => {
    const worker = args.indexOf('--worker');
    if (worker !== -1) {
      const status = JSON.parse(fs.readFileSync(path.join(args[worker + 1], 'status.json'), 'utf8'));
      assert.equal(status.sandbox_setup_warning, ${JSON.stringify(FINALIZATION_WARNING)});
    }
    return spawn(command, args, options);
  };
}
syncBuiltinESMExports();
const wrappers = ${JSON.stringify(wrappers)};
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (!context.parentURL?.endsWith('/launcher.mjs') || !Object.hasOwn(wrappers, specifier)) return resolved;
    const wrapper = wrappers[specifier].replaceAll('ORIGINAL_URL', JSON.stringify(resolved.url));
    return { url: 'data:text/javascript,' + encodeURIComponent(wrapper), shortCircuit: true };
  },
});
if (${scenario === 'finalize-failed'}) {
  const rename = fs.renameSync;
  const record = ${JSON.stringify(tree.record)};
  fs.renameSync = (from, to) => {
    // Let the pending write succeed so only finalization reports a warning.
    if (to === record && fs.existsSync(record)) throw Object.assign(new Error('fixture denied finalization'), { code: 'EACCES' });
    return rename(from, to);
  };
}
const setupElapsedSteps = ${JSON.stringify(setupElapsedSteps)};
let claimElapsedMs = ${claimElapsedMs};
if (${observeContention} || claimElapsedMs || setupElapsedSteps.length) {
  let elapsed = 0;
  const realNow = performance.now.bind(performance);
  Object.defineProperty(performance, 'now', { value: () => realNow() + elapsed });
  const listen = net.Server.prototype.listen;
  let first = true;
  net.Server.prototype.listen = function (address, ...args) {
    if (typeof address === 'string' && address.includes('llm-bridge-order-')) {
      elapsed += claimElapsedMs;
      claimElapsedMs = 0;
    }
    // The acquired lock self-check also gets EADDRINUSE. Only the first listen proves contention.
    if (typeof address === 'string' && address.includes('llm-bridge-sandbox-setup-')) {
      elapsed += setupElapsedSteps.shift() ?? 0;
      if (${observeContention} && first) this.once('error', (error) => {
        if (error.code === 'EADDRINUSE') process.send('setup-contended');
      });
      first = false;
    }
    return listen.call(this, address, ...args);
  };
}
const { runCodexCommand } = await import(${JSON.stringify(ENTRY)});
process.exitCode = await runCodexCommand(process.argv.slice(1));
if (process.connected) process.disconnect();
`;
  return {
    args: ['--input-type=module', '-e', source, '--', ...argv],
    options: {
      cwd: tree.repo,
      env: { ...tree.env, FIXTURE_SANDBOX: scenario, FIXTURE_CODEX_VERSION: version },
      windowsHide: true,
    },
  };
}

function launch(tree, settings) {
  const { args, options } = invocation(tree, settings);
  return spawnSync(process.execPath, isolatedNodeArgs(tree.profile, [...args]), {
    ...options, encoding: 'utf8', timeout: 20_000,
  });
}

function launchWithIpc(tree, settings) {
  const { args, options } = invocation(tree, settings);
  const child = spawn(process.execPath, isolatedNodeArgs(tree.profile, [...args]), {
    ...options, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const output = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr']) {
    child[stream].setEncoding('utf8').on('data', (chunk) => { output[stream] += chunk; });
  }
  const done = once(child, 'close').then(([status]) => ({ ...output, status }));
  const message = Promise.race([once(child, 'message').then(([value]) => value), done]);
  return { child, done, message };
}

function takeCalls(tree) {
  const trace = fs.readFileSync(tree.trace, 'utf8').trimEnd();
  fs.writeFileSync(tree.trace, '', 'utf8');
  return trace ? trace.split(/\r?\n/).map((line) => JSON.parse(line)[0]) : [];
}

function folders(tree) {
  return fs.readdirSync(tree.project, { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

function assertAction(text, action) {
  const rows = text.trimEnd().split(/\r?\n/);
  const expected = orderDiagnosticMessage('next-action', { variant: action });
  assert.deepEqual(rows.filter((row) => row.startsWith('Action: ')), [expected]);
  assert.equal(rows.at(-1), expected);
}

function assertRefused(output, action, reason, exit = 1) {
  assert.equal(output.status, exit, output.stderr || output.stdout || output.error?.message);
  assert.equal(output.stdout, '');
  assert.match(output.stderr, reason);
  assert.match(output.stderr, /The run folder was not created; quota was not spent\./);
  assertAction(output.stderr, action);
}

function launchedRun(tree, output) {
  assert.equal(output.status, 0, output.stderr || output.stdout || output.error?.message);
  assert.equal(output.stderr, '');
  assert.match(output.stdout, /^RUN=/m);
  const names = folders(tree);
  assert.equal(names.length, 1);
  const runDir = path.join(tree.project, names[0]);
  const status = readJson(path.join(runDir, 'status.json'));
  assert.equal(status.order_id, tree.orderId);
  return { runDir, status };
}

function assertStarted(tree, output, source = 'live') {
  const { runDir, status } = launchedRun(tree, output);
  assert.equal(status.sandbox_probe.outcome, 'alive');
  assert.equal(status.sandbox_probe.source, source);
  if (source === 'live') assert.equal(status.sandbox_probe.attempts[0].completion, 'closed');
  return { runDir, status };
}

export {
  ALIVE, FINALIZATION_WARNING, READY, WINDOWS, assertAction, assertRefused, assertStarted, fixture, folders,
  launch, launchWithIpc, launchedRun, readJson, takeCalls,
};
