/** OW-134: an unfinished Windows setup check refuses before registration can spend quota. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { resolveSandboxSetupRoot } from '../../src/home/lib/brand-home.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { resolveProjectRunsDir } from '../../src/home/lib/runner/project-dir.mjs';
import { SANDBOX_PROBE_MARKER } from '../../src/home/lib/runner/sandbox-probe.mjs';
import { sandboxSetupIdentity, sandboxSetupKey } from '../../src/home/lib/runner/sandbox-setup-identity.mjs';
import { SANDBOX_SETUP_COOLDOWN_MS } from '../../src/home/lib/runner/sandbox-setup-record.mjs';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';

const ENTRY = new URL('../../src/home/lib/run-codex.mjs', import.meta.url).href;
const WINDOWS = { skip: process.platform !== 'win32' && 'The fake codex.cmd and account lock are Windows fixtures.' };
const READY = ['--version', 'login'];
const ALIVE = ['sandbox', 'sandbox'];
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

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

  fs.writeFileSync(script, `
import fs from 'node:fs';
const args = process.argv.slice(2);
const scenario = process.env.FIXTURE_SANDBOX;
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\\n', 'utf8');
switch (args[0]) {
  case '--version': console.log('codex-cli 0.154.0'); break;
  case 'login': console.log('Logged in using ChatGPT'); break;
  case 'sandbox':
    if (scenario === 'timeout') {
      // Outlast the probe deadline, with a backstop if its tree kill regresses.
      await new Promise((resolve) => setTimeout(resolve, 3500));
    } else if (scenario === 'dead') {
      console.error('windows sandbox failed: helper_unknown_error: apply deny-read ACLs');
      process.exitCode = 1;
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
  return { env, profile, config, record, recordRoot, trace, repository, ...repository('first-order') };
}

function invocation(tree, { scenario = 'alive', holdRegistration = false, observeContention = false } = {}) {
  const { argv } = orderInvocation({
    agent: 'codex-build',
    order: { repository: tree.repo, 'order id': tree.orderId, slug: tree.orderId, scope: 'existing.mjs' },
    advice: 'mechanical', task: 'Check the fixture file.', dir: tree.repo,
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
  const source = `
import childProcess from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
${launcherProcessMocks({ worker: 'spawn', probe: 'real', workerPid: 'parent' })}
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
if (${observeContention}) {
  const listen = net.Server.prototype.listen;
  let first = true;
  net.Server.prototype.listen = function (address, ...args) {
    // The acquired lock self-check also gets EADDRINUSE. Only the first listen proves contention.
    if (first && typeof address === 'string' && address.includes('llm-bridge-sandbox-setup-')) {
      first = false;
      this.once('error', (error) => {
        if (error.code === 'EADDRINUSE') process.send('setup-contended');
      });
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
    options: { cwd: tree.repo, env: { ...tree.env, FIXTURE_SANDBOX: scenario }, windowsHide: true },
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
  const calls = fs.readFileSync(tree.trace, 'utf8').trimEnd().split(/\r?\n/).map(JSON.parse);
  fs.writeFileSync(tree.trace, '', 'utf8');
  return calls.map((args) => args[0]);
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

function assertStarted(tree, output) {
  assert.equal(output.status, 0, output.stderr || output.stdout || output.error?.message);
  assert.equal(output.stderr, '');
  assert.match(output.stdout, /^RUN=/m);
  const names = folders(tree);
  assert.equal(names.length, 1);
  const status = readJson(path.join(tree.project, names[0], 'status.json'));
  assert.equal(status.order_id, tree.orderId);
  assert.equal(status.sandbox_probe.outcome, 'alive');
  assert.equal(status.sandbox_probe.attempts[0].completion, 'closed');
}

test('an unfinished check refuses for free, then allows a fresh check after the pause', WINDOWS, (t) => {
  const tree = fixture(t);
  assertRefused(launch(tree, { scenario: 'timeout' }), 'sandbox-setup-deferred', /This sandbox check did not finish cleanly/);
  assert.deepEqual(takeCalls(tree), [...READY, 'sandbox']);
  assert.deepEqual(folders(tree), []);
  const cooldown = readJson(tree.record);
  assert.equal(cooldown.state, 'cooldown');
  assert.equal(cooldown.cooldownReason, 'interrupted');
  assert.equal(Date.parse(cooldown.retryAt) - Date.parse(cooldown.at), SANDBOX_SETUP_COOLDOWN_MS);

  const retry = launch(tree);
  assertRefused(retry, 'sandbox-setup-deferred', /An earlier sandbox check did not finish cleanly/);
  assert.ok(retry.stderr.includes(cooldown.retryAt));
  assert.deepEqual(takeCalls(tree), READY);
  assert.deepEqual(folders(tree), []);
  assert.deepEqual(readJson(tree.record), cooldown);

  const past = Date.now() - 1000;
  fs.writeFileSync(tree.record, JSON.stringify({
    ...cooldown, at: new Date(past - SANDBOX_SETUP_COOLDOWN_MS).toISOString(), retryAt: new Date(past).toISOString(),
  }), 'utf8');
  assertStarted(tree, launch(tree));
  assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
  assert.equal(readJson(tree.record).state, 'ready');
});

for (const scenario of ['dead', 'busy', 'broken-marking']) {
  test(`a ${scenario} refusal leaves the next check eligible`, WINDOWS, (t) => {
    const tree = fixture(t);
    if (scenario === 'busy') {
      const active = path.join(tree.project, 'other-live-run');
      fs.mkdirSync(active);
      fs.writeFileSync(path.join(active, 'status.json'), JSON.stringify({
        state: 'running', pid: process.pid, agent: 'codex-build', repo: tree.repo,
        order_id: 'busy-order', slug: 'busy-order', started_at: new Date().toISOString(),
      }), 'utf8');
    }
    const output = launch(tree, { scenario });
    if (scenario === 'dead') {
      assertRefused(output, 'sandbox-dead', /The Codex sandbox on this host cannot start a process/, 2);
      assert.deepEqual(takeCalls(tree), [...READY, 'sandbox', 'sandbox', '--version']);
    } else {
      if (scenario === 'busy') {
        assertRefused(output, 'run-in-progress', /already active for this repository/);
      } else {
        assert.equal(output.status, 1, output.stderr || output.stdout || output.error?.message);
        assert.equal(output.stderr, '');
        assert.match(output.stdout, /^FAIL — .*settlementMarking.*must be true or false[^\r\n]*\r?\nThe run folder was not created; quota was not spent\./);
        assertAction(output.stdout, 'runner-fault');
        assert.equal(output.stdout.trimEnd().split(/\r?\n/).length, 3);
        fs.writeFileSync(tree.config, '{}\n', 'utf8');
      }
      assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
    }
    assert.deepEqual(folders(tree), scenario === 'busy' ? ['other-live-run'] : []);
    assert.equal(readJson(tree.record).state, 'ready');
    const next = { ...tree, ...tree.repository('next-order') };
    assertStarted(next, launch(next));
    assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
  });
}

for (const mode of ['unreadable', 'unwritable']) {
  test(`an ${mode} setup record refuses before starting a sandbox`, WINDOWS, (t) => {
    const tree = fixture(t);
    if (mode === 'unreadable') {
      fs.mkdirSync(tree.record, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(tree.recordRoot), { recursive: true });
      fs.writeFileSync(tree.recordRoot, 'This file blocks creation of the record directory.\n', 'utf8');
    }
    assertRefused(launch(tree), 'sandbox-setup-record', /The shared sandbox setup record could not be read or written/);
    assert.deepEqual(takeCalls(tree), READY);
    assert.deepEqual(folders(tree), []);
  });
}

test('a setup finalization warning leaves an admitted launch successful and silent', WINDOWS, (t) => {
  const tree = fixture(t);
  const output = launch(tree, { scenario: 'finalize-failed' });
  assertStarted(tree, output);
  assert.doesNotMatch(output.stdout, /shared sandbox setup record|^Action: /m);
  assert.equal(readJson(tree.record).state, 'pending');
  assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
});

test('different repositories wait for the same account setup lock through registration', WINDOWS, async (t) => {
  const tree = fixture(t);
  const second = { ...tree, ...tree.repository('second-order') };
  const firstLaunch = launchWithIpc(tree, { holdRegistration: true });
  let secondLaunch;
  const stop = setTimeout(() => {
    firstLaunch.child.kill();
    secondLaunch?.child.kill();
  }, 20_000);
  try {
    assert.equal(await firstLaunch.message, 'registering');
    assert.equal(readJson(tree.record).state, 'pending');
    assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
    secondLaunch = launchWithIpc(second, { observeContention: true });
    assert.equal(await secondLaunch.message, 'setup-contended');
    assert.deepEqual(takeCalls(tree), READY);
    assert.deepEqual(folders(second), []);
    firstLaunch.child.send('proceed');
    const [firstResult, secondResult] = await Promise.all([firstLaunch.done, secondLaunch.done]);
    assertStarted(tree, firstResult);
    assertStarted(second, secondResult);
    assert.deepEqual(takeCalls(tree), ALIVE);
  } finally {
    clearTimeout(stop);
    for (const run of [firstLaunch, secondLaunch].filter(Boolean)) {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill();
      await run.done;
    }
  }
});
