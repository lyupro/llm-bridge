/** Guards the typed Git-read command and installed-home boundary established by Plan_85 D29 and D31. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GIT_READ_COMMAND } from '../../cli/git-read.mjs';
import { brandStateDir } from '../../src/home/lib/brand-home.mjs';
import { parseJsonText } from '../../src/home/lib/json-file.mjs';
import { ENV_KEYS } from '../../src/home/lib/package-identity.mjs';
import { GIT_READ_PROTOCOL } from '../../src/home/lib/runner/git-binding.mjs';
import { publishGitReadBinding } from '../../src/home/lib/runner/git-read-publish.mjs';
import { startGitRead } from '../../src/home/lib/runner/worker-git-read.mjs';
import { NOW } from '../runner/git-binding-fixture.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const BIN = fileURLToPath(new URL('../../bin/llm-bridge.mjs', import.meta.url));
const COMMAND_ENTRY = new URL('../../src/home/lib/runner/git-read-command.mjs', import.meta.url).href;
const GIT_READ = new URL('../../src/home/lib/runner/git-read.mjs', import.meta.url).href;
const KEY = '--fixture-binding-key';
const COMMIT = 'a'.repeat(40);
const RECEIPT = { launchId: 'launch', digest: 'digest', protocolVersion: GIT_READ_PROTOCOL };

function installEntry(homeRoot, source) {
  const entry = path.join(homeRoot, 'lib', 'runner', 'git-read-command.mjs');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, source, 'utf8');
  return import(pathToFileURL(entry).href);
}

function invoke(argv, homeRoot) {
  const result = spawnSync(process.execPath, [BIN, 'git-read', ...argv], {
    cwd: homeRoot,
    env: { ...process.env, [ENV_KEYS.home]: homeRoot },
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  return result;
}

async function handle(argv, homeRoot, cwd = homeRoot) {
  let stdout = '';
  let stderr = '';
  const status = await GIT_READ_COMMAND.handler(argv, {
    log: (message) => { stdout += `${message}\n`; },
    error: (message) => { stderr += `${message}\n`; },
  }, { homeRoot, cwd, now: NOW });
  return { status, stdout, stderr };
}

function readResult({ status, stdout, stderr }, exitCode, key = KEY) {
  assert.equal(status, exitCode, stderr);
  assert.equal(stderr, '');
  assert.equal(stdout.includes(key), false, 'stdout must not disclose the binding');
  assert.match(stdout, /^\{[^\r\n]*\}\n$/);
  return parseJsonText('git-read stdout', stdout);
}

test('typed operations pass exactly their operands and the verbatim binding to the installed entry', async () => {
  const homeRoot = makeTempTree('git-read-cli-grammar-');
  const { calls } = await installEntry(homeRoot, `
    export const GIT_READ_COMMAND_PROTOCOL = 1;
    export { gitReadHandshake } from ${JSON.stringify(COMMAND_ENTRY)};
    export const calls = [];
    export function runGitReadCommand(request) {
      calls.push(request);
      return { ok: true, operation: request.operation, output: '', receipt: ${JSON.stringify(RECEIPT)} };
    }
  `);
  const cwd = makeTempTree('git-read-cli-cwd-');
  const cases = [
    ['status', [], {}],
    ['diff-head', ['--paths', 'src/évidence.mjs', 'docs'], { paths: ['src/évidence.mjs', 'docs'] }],
    ['diff-base', [], {}],
    ['show', ['--commit', COMMIT], { commit: COMMIT }],
    ['show', ['--commit', 'B'.repeat(64), '--paths', 'src'], { commit: 'B'.repeat(64), paths: ['src'] }],
    ['log', ['--count', '01'], { count: 1 }],
    ['log', ['--count', '12', '--paths', 'src'], { count: 12, paths: ['src'] }],
  ];
  const requests = [];
  for (const [operation, args, operands] of cases) {
    const result = readResult(await handle([operation, '--binding', KEY, ...args], homeRoot, cwd), 0);
    assert.deepEqual(result, { ok: true, operation, output: '', receipt: RECEIPT });
    requests.push({ homeRoot, cwd, now: NOW, operation, token: KEY, operands });
  }
  for (const token of ['--help', '--binding']) {
    readResult(await handle(['status', '--binding', token], homeRoot, cwd), 0, token);
    requests.push({ homeRoot, cwd, now: NOW, operation: 'status', token, operands: {} });
  }
  assert.deepEqual(calls, requests);
});

test('invalid usage never calls the installed entry', async () => {
  const homeRoot = makeTempTree('git-read-cli-invalid-');
  const { calls } = await installEntry(homeRoot, `
    export const GIT_READ_COMMAND_PROTOCOL = 1;
    export const calls = [];
    export function runGitReadCommand(request) { calls.push(request); }
  `);
  const binding = ['--binding', KEY];
  const status = ['status', ...binding];
  const show = ['show', ...binding];
  const log = ['log', ...binding];
  const cases = [
    [], ['status'], ['status', '--binding'], ['status', '--binding', ''],
    ['unknown', ...binding], ['--help', ...status], ['status', '--help'],
    [...status, ...binding], [...status, '--unknown', KEY], [...status, KEY],
    [...status, '--commit', COMMIT], [...status, '--count', '1'],
    ['diff-base', ...binding, '--base', COMMIT],
    [...show], [...show, '--commit'], [...show, '--commit', 'HEAD'], [...show, '--commit', COMMIT.slice(1)],
    [...show, '--commit', COMMIT, '--commit', COMMIT],
    [...log], [...log, '--count'], [...log, '--count', '1', '--count', '1'],
    ...['1.5', '0', '-1', '+2', '1e2', ' 2', '0x10', '9007199254740993'].map((count) => [...log, '--count', count]),
    [...status, '--paths'], [...status, '--paths', ''], [...status, '--paths', 'src', '--paths', 'docs'],
    [...show, '--paths', 'src', '--commit', COMMIT],
    [...status, '--no-pager'], [...status, '--paths', 'src', '--no-pager'], [...status, '--'],
  ];
  for (const argv of cases) {
    const result = readResult(await handle(argv, homeRoot), 2);
    assert.deepEqual(result, { ok: false, outcome: 'usage', reason: result.reason });
    assert.ok(result.reason);
  }
  assert.deepEqual(calls, []);
});

test('the executable prints help only for a help request and emits one UTF-8 JSON line for all four outcomes', async () => {
  const homeRoot = makeTempTree('git-read-cli-executable-');
  await installEntry(homeRoot, `
    export const GIT_READ_COMMAND_PROTOCOL = 1;
    export { gitReadHandshake } from ${JSON.stringify(COMMAND_ENTRY)};
    export function runGitReadCommand({ operation, token }) {
      if (operation === 'status') {
        return { ok: true, operation, output: 'révision\\n' + token, receipt: ${JSON.stringify(RECEIPT)} };
      }
      if (operation === 'diff-head') {
        return { ok: false, operation, outcome: 'git-evidence-unavailable', reason: 'retired-binding' };
      }
      throw new Error('Failure with ' + token);
    }
  `);
  const help = invoke(['--help'], homeRoot);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, '');
  assert.equal(help.stdout.includes(KEY), false);
  assert.match(help.stdout, /^Usage:\n/);
  assert.deepEqual(help.stdout.split('\n').filter((line) => line.startsWith('  llm-bridge git-read ')),
    GIT_READ_COMMAND.usage.map((line) => `  ${line}`));

  const binding = ['--binding', KEY];
  assert.deepEqual(readResult(invoke(['status', ...binding], homeRoot), 0), {
    ok: true, operation: 'status', output: 'révision\n[redacted]', receipt: RECEIPT,
  });
  assert.deepEqual(readResult(invoke(['diff-head', ...binding], homeRoot), 3), {
    ok: false, operation: 'diff-head', outcome: 'git-evidence-unavailable', reason: 'retired-binding',
  });
  const usage = readResult(invoke(['--help', 'status', ...binding], homeRoot), 2);
  assert.equal(usage.outcome, 'usage');
  assert.equal(usage.ok, false);
  const failure = readResult(invoke(['diff-base', ...binding], homeRoot), 1);
  assert.equal(failure.outcome, 'home-unavailable');
  assert.equal(failure.ok, false);
  assert.match(failure.reason, /Run llm-bridge update\./);
});

test('a missing or incompatible installed entry refuses the request without fallback', async () => {
  const homeRoot = makeTempTree(`git-read-cli-${KEY}-`);
  const argv = ['status', '--binding', KEY];
  const missing = readResult(await handle(argv, homeRoot), 1);
  assert.equal(missing.ok, false);
  assert.equal(missing.outcome, 'home-unavailable');
  assert.match(missing.reason, /cannot load.*Run llm-bridge update\./);

  const incompatibleHome = makeTempTree('git-read-cli-incompatible-');
  const { calls } = await installEntry(incompatibleHome, `
    export const GIT_READ_COMMAND_PROTOCOL = 2;
    export const calls = [];
    export function runGitReadCommand(request) { calls.push(request); }
  `);
  const incompatible = readResult(await handle(argv, incompatibleHome), 1);
  assert.equal(incompatible.ok, false);
  assert.equal(incompatible.outcome, 'home-unavailable');
  assert.match(incompatible.reason, /Expected Git-read command protocol 1.*Run llm-bridge update\./);
  assert.deepEqual(calls, []);

  const incompleteHome = makeTempTree('git-read-cli-incomplete-');
  await installEntry(incompleteHome, 'export const GIT_READ_COMMAND_PROTOCOL = 1;');
  const incomplete = readResult(await handle(argv, incompleteHome), 1);
  assert.equal(incomplete.outcome, 'home-unavailable');
  assert.match(incomplete.reason, /runGitReadCommand export.*Run llm-bridge update\./);
});

test('the installed command authorizes a live launch and refuses the same binding after retirement', async (t) => {
  const homeRoot = makeTempTree('git-read-cli-live-home-');
  const repoRoot = makeTempTree('git-read-cli-repo-');
  const runDir = makeTempTree('git-read-cli-run-');
  const grant = {
    paths: { kind: 'listed', list: ['source.mjs'] },
    operations: ['status'],
    target: { kind: 'uncommitted' },
    history: null,
  };
  const { launchId, digest, recordFile, expiresAt } = publishGitReadBinding({
    runDir, homeRoot, agent: 'codex-review', phase: null, repoRoot, grant, budgetMinutes: 5, now: NOW,
  });
  const order = {
    agent: 'codex-review',
    repo: repoRoot,
    git_read: { launch_id: launchId, digest, record_file: recordFile, expires_at: expiresAt },
  };
  fs.writeFileSync(path.join(runDir, 'worker.json'), JSON.stringify(order), 'utf8');
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({ state: 'running', pid: process.pid }), 'utf8');
  const { token, finish } = await startGitRead({
    runDir, order, stateDir: brandStateDir(homeRoot), now: () => NOW,
  });
  t.after(finish);

  const { evidenceCalls } = await installEntry(homeRoot, `
    import { runGitReadCommand as run } from ${JSON.stringify(COMMAND_ENTRY)};
    import { gitRead } from ${JSON.stringify(GIT_READ)};
    export { GIT_READ_COMMAND_PROTOCOL, gitReadHandshake } from ${JSON.stringify(COMMAND_ENTRY)};
    export const evidenceCalls = [];
    function evidence(request) {
      evidenceCalls.push(request);
      return { ok: true, output: 'status evidence' };
    }
    export function runGitReadCommand(request) {
      return run({ ...request, gitReadImpl: (args) => gitRead({ ...args, evidence }) });
    }
  `);
  const argv = ['status', '--binding', token];
  assert.deepEqual(readResult(await handle(argv, homeRoot, repoRoot), 0, token), {
    ok: true, operation: 'status', output: 'status evidence',
    receipt: { launchId, digest, protocolVersion: GIT_READ_PROTOCOL },
  });
  assert.deepEqual(evidenceCalls, [{
    repo: fs.realpathSync.native(repoRoot), paths: grant.paths, operation: 'status', operands: {}, limits: undefined,
  }]);

  await finish();
  const retired = readResult(await handle(argv, homeRoot, repoRoot), 3, token);
  assert.equal(retired.ok, false);
  assert.equal(retired.operation, 'status');
  assert.equal(retired.outcome, 'git-evidence-unavailable');
  assert.match(retired.reason, /^(?:retired-binding|unknown-binding)$/);
  assert.equal(evidenceCalls.length, 1);
});
