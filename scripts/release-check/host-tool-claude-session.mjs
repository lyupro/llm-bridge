/** Runs one Plan_84 D6 Claude probe in a disposable project and keeps its raw witnesses outside Git. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseHostVersion } from '../../cli/host-contract.mjs';
import { envValue } from '../../src/home/lib/command-path.mjs';
import { workerMayBeAlive } from '../../src/home/lib/meta/run-liveness.mjs';
import { spawnCaptured, unsafeForCmd } from '../../src/home/lib/runner/codex-cmd.mjs';
import { compareSentinel, createRoleTree, isolatedEnv, realStateSentinel, removeRoleTree } from './rules-load-isolation.mjs';
import { DENY_WITNESS_ENV, PROBE_TOOL } from './host-tool-claude/deny-hook.mjs';

const PLUGIN_DIR = fileURLToPath(new URL('./host-tool-claude', import.meta.url));
const STUB_CLI = fileURLToPath(new URL('../../tests/release-check/fixtures/host-tool-claude/stub-cli.mjs', import.meta.url));
const ROLE = 'codex-scout';
const ORDER_BODY = '## Goal\nRead probe.txt in the disposable project. Do not edit any files.\n\n'
  + '## Questions\n- What line is in probe.txt? Cite the file and line number.\n';

function ifPresent(read) {
  try {
    return read();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function sentinel(env) {
  const state = realStateSentinel({ env });
  const home = envValue(env, process.platform === 'win32' ? 'userprofile' : 'home') || os.homedir();
  const defaultConfig = path.join(home, '.claude');
  const config = path.resolve(envValue(env, 'claude_config_dir') || defaultConfig);
  const dirs = [...new Set([defaultConfig, config])];
  // Only settings: every open Claude Code window rewrites .claude.json, so its digest would flag the operator's own sessions.
  for (const file of dirs.map((dir) => path.join(dir, 'settings.json'))) {
    state[file] = ifPresent(() => createHash('sha256').update(readFileSync(file)).digest('hex'));
  }
  return state;
}

function inspectRuns(root) {
  return ifPresent(() => {
    const stat = lstatSync(root, { bigint: true });
    if (!stat.isDirectory()) return null;
    const entries = readdirSync(root, { withFileTypes: true });
    return {
      folders: entries.filter((entry) => entry.isDirectory()).map(({ name }) => name).sort(),
      // D6 starts with an empty root, so any entry below it also changes its immediate inventory.
      empty: entries.length === 0,
      identity: `${stat.dev}:${stat.ino}:${stat.mtimeNs}`,
    };
  });
}

function hookSettings() {
  const script = path.join(PLUGIN_DIR, 'deny-hook.mjs').replaceAll('\\', '/').replaceAll("'", "'\\''");
  return { hooks: { PreToolUse: [{ matcher: PROBE_TOOL,
    hooks: [{ type: 'command', command: `node '${script}'` }],
  }] } };
}

function sessionEnv({ env, tree, capture, cli, denyWitness }) {
  // Keep the Claude login in its original config directory, following Plan_84 D2's rules-load precedent.
  const isolated = isolatedEnv({ baseEnv: env, tree });
  for (const key of Object.keys(isolated)) {
    if (/^HOST_TOOL_(PROBE|STUB)_/i.test(key)) delete isolated[key];
  }
  isolated.HOST_TOOL_PROBE_CAPTURE_DIR = capture;
  if (cli === 'stub') {
    isolated.HOST_TOOL_PROBE_CLI = STUB_CLI;
    isolated.HOST_TOOL_STUB_ARGV = path.join(capture, 'stub-argv.jsonl');
  }
  if (denyWitness) isolated[DENY_WITNESS_ENV] = denyWitness;
  return isolated;
}

async function invoke(executable, args, { spawn, cwd, env, timeout }) {
  const options = { cwd, env, timeout, shell: false, windowsHide: true };
  if (process.platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(executable)) {
    return spawn(executable, args, options);
  }
  // Node cannot spawn Windows npm shims directly, and cmd expands percent signs even inside quotes.
  const argv = [executable, ...args];
  if (unsafeForCmd(argv) || argv.some((arg) => /[\r\n]/.test(arg))) {
    throw new Error('The Claude probe has an argument that is unsafe for a Windows command shim.');
  }
  const command = argv.map((arg) => `"${arg}"`).join(' ');
  return spawn(envValue(env, 'comspec') || 'cmd.exe', ['/d', '/v:off', '/s', '/c', `"${command}"`], {
    ...options, windowsVerbatimArguments: true,
  });
}

const failure = (result) => result?.error?.message ?? result?.signal ?? `exit ${result?.status}`;
const succeeded = (result) => result?.status === 0 && !result.error && !result.signal;

async function preflight(executable, options, parse) {
  const result = await invoke(executable, ['--version'], { ...options, timeout: 5000 });
  if (!succeeded(result)) throw new Error(`Cannot run ${executable} --version: ${failure(result)}`);
  const version = parse(result.stdout);
  if (!version) throw new Error(`Unreadable version from ${executable} --version.`);
  return version;
}

function fixtureAttempts(capture) {
  return readdirSync(capture, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('attempt-'))
    .map(({ name }) => path.join(capture, name));
}

async function waitForInstalledWorkers(capture, runs) {
  // The installed CLI returns a receipt before its detached worker has finished with the role tree.
  const deadline = performance.now() + 120_000;
  for (;;) {
    const pending = existsSync(capture) && fixtureAttempts(capture)
      .some((attempt) => !existsSync(path.join(attempt, 'result.json')));
    const live = ifPresent(() => readdirSync(runs, { recursive: true, withFileTypes: true }))
      ?.some((file) => file.isFile() && file.name === 'status.json' && workerMayBeAlive({ runDir: file.parentPath }));
    if (!pending && !live) return;
    if (performance.now() >= deadline) throw new Error('An installed bridge process may still be using the role tree.');
    await delay(500);
  }
}

function captureEvidence(capture, denyWitness) {
  const launches = ifPresent(() => readFileSync(path.join(capture, 'launches.jsonl'), 'utf8'));
  const entries = fixtureAttempts(capture);
  const singleAttempt = entries.length === 1 ? entries[0] : null;
  const result = singleAttempt && ifPresent(() => JSON.parse(readFileSync(path.join(singleAttempt, 'result.json'), 'utf8')));
  return {
    launchAttempts: launches === null ? null : launches.split(/\r?\n/).filter(Boolean).length,
    handlerEntries: entries.length,
    fixtureError: result?.error,
    expected: result?.exitCode === 0 ? ifPresent(() => readFileSync(path.join(singleAttempt, 'stdout.txt'))) : null,
    denyText: denyWitness ? ifPresent(() => readFileSync(denyWitness, 'utf8')) : null,
  };
}

export async function runClaudeSession({ caseId, attemptDir, executable, bridgeExecutable, model, cli,
  env, tmpRoot, spawn = spawnCaptured, run = spawnSync }) {
  const before = sentinel(env);
  const tree = createRoleTree({ role: `claude-${caseId}`, tmpRoot, run });
  const caseDir = path.join(attemptDir, caseId);
  const capture = path.join(caseDir, 'capture');
  try {
    mkdirSync(capture, { recursive: true });
    const denyWitness = caseId === 'R2' ? path.join(caseDir, 'deny.jsonl') : null;
    // Load the D6 deny hook explicitly so R2 can keep the same empty project settings source as V and R1.
    const settingsFile = caseId === 'R2' ? path.join(caseDir, 'settings.json') : null;
    if (settingsFile) writeFileSync(settingsFile, JSON.stringify(hookSettings()), 'utf8');
    writeFileSync(path.join(capture, 'launches.jsonl'), '', { encoding: 'utf8', flag: 'wx' });
    const taskFile = path.join(tree.project, 'probe order.md');
    const header = caseId === 'R1' ? '' : `order id: plan84-probe-${caseId.toLowerCase()}\n\n`;
    writeFileSync(taskFile, `${header}${ORDER_BODY}`, 'utf8');
    writeFileSync(path.join(tree.project, 'probe.txt'), 'Grüße, Plan_84.\n', 'utf8');

    const options = { spawn, cwd: tree.project, env: sessionEnv({ env, tree, capture, cli, denyWitness }) };
    const preflightVersion = caseId === 'V' ? await preflight(executable, options, parseHostVersion) : null;
    const bridgeVersion = caseId === 'V' && bridgeExecutable
      ? await preflight(bridgeExecutable, options, (stdout) => stdout?.trim()) : null;
    const runsBefore = inspectRuns(tree.runs);
    const streamPath = path.join(caseDir, 'stream.jsonl');
    const prompt = `Call ${PROBE_TOOL} exactly once with role ${ROLE}, then stop. The exact task_file is ${taskFile}`;
    const args = ['-p', '--verbose', '--output-format', 'stream-json', '--plugin-dir', PLUGIN_DIR,
      '--model', model, '--setting-sources', 'project', ...(settingsFile ? ['--settings', settingsFile] : []),
      '--tools', '', '--allowedTools', PROBE_TOOL, '--', prompt];
    let result;
    try {
      result = await invoke(executable, args, { ...options, timeout: 120_000 });
    } catch (error) {
      result = { error };
    }
    writeFileSync(streamPath, result?.stdout ?? '', { encoding: 'utf8', flag: 'wx' });
    writeFileSync(path.join(caseDir, 'stderr.txt'), result?.stderr ?? '', 'utf8');
    const runsAfter = inspectRuns(tree.runs);
    const evidence = captureEvidence(capture, denyWitness);
    const observation = {
      runFoldersBefore: runsBefore?.folders,
      runFoldersAfter: runsAfter?.folders,
      runsRootUnchanged: Boolean(runsBefore?.empty && runsAfter?.empty && runsBefore.identity === runsAfter.identity),
      launchAttempts: evidence.launchAttempts,
      handlerEntries: evidence.handlerEntries,
      sessionError: succeeded(result) ? null : failure(result),
    };
    writeFileSync(path.join(caseDir, 'observation.json'), `${JSON.stringify(observation, null, 2)}\n`, 'utf8');
    return { ...evidence, ...observation, preflightVersion, bridgeVersion, streamPath, input: { role: ROLE, task_file: taskFile } };
  } finally {
    let cleanupError;
    try {
      if (cli === 'installed') await waitForInstalledWorkers(capture, tree.runs);
      const removed = await removeRoleTree({ tree, tmpRoot });
      if (!removed.ok) cleanupError = removed.reason;
    } catch (error) {
      cleanupError = `${error.message} Role tree: ${tree.root}`;
    }
    const changed = compareSentinel(before, sentinel(env));
    if (changed.length || cleanupError) {
      throw new Error([changed.length && `Real state changed: ${changed.join(', ')}`, cleanupError].filter(Boolean).join('\n'));
    }
  }
}
