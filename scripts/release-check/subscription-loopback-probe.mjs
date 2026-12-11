/** Runs the opt-in Plan_85 subscription feasibility probe and publishes one redacted attempt record. */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { codexSpawnSpec, spawnCaptured, stopCodex, unsafeForCmd } from '../../src/home/lib/runner/codex-cmd.mjs';
import { parseCodexReleaseLine } from '../../src/home/lib/runner/codex-home-root-refusal-releases.mjs';
import { startLoopbackObserver } from '../../src/home/lib/runner/loopback-observer.mjs';
import { runSandboxArgs } from '../../src/home/lib/runner/sandbox-flags.mjs';
import { judgeProbe, PROBE_COMMAND } from './subscription-loopback-analysis.mjs';

const USAGE = 'Usage: npm run release-check:subscription-loopback -- --model <id> --upstream <base url> [--attempt-dir <path>] [--upstream-insecure-loopback]';
const TASK = `Use the exec_command tool directly (not a script) to run exactly ${PROBE_COMMAND} once. Run no other command, then answer with the single word DONE.\n`;
const TIMEOUT_MS = 5 * 60_000;
const DRAIN_MS = 5_000;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f]/;

function argumentsFor(argv) {
  const names = new Map([['--model', 'model'], ['--upstream', 'upstream'], ['--attempt-dir', 'attemptDir']]);
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--upstream-insecure-loopback') {
      if (args.upstreamInsecureLoopback) return null;
      args.upstreamInsecureLoopback = true;
      continue;
    }
    const name = names.get(flag);
    const value = argv[++index];
    if (!name || Object.hasOwn(args, name) || typeof value !== 'string' || !value.trim() ||
        value.startsWith('--') || CONTROL_CHARACTERS.test(value)) return null;
    args[name] = value;
  }
  if (!args.model || !/^[a-z0-9][a-z0-9._:/@+-]*$/i.test(args.model) || !args.upstream) return null;
  // P2 forwards an origin and path. Reject URL components it cannot forward faithfully.
  const rehearsalBase = args.upstreamInsecureLoopback && /^http:\/\/127\.0\.0\.1:\d+(?:\/|$)/i.test(args.upstream);
  if ((!/^https:\/\/[^/]/i.test(args.upstream) && !rehearsalBase) || /[\s\\?#]/.test(args.upstream)) return null;
  const upstream = URL.parse(args.upstream);
  if (!upstream?.hostname || upstream.username || upstream.password) return null;
  return args;
}

function fixtureText() {
  return Array.from({ length: 42 }, (_, index) =>
    `Fixture ${String(index + 1).padStart(2, '0')}: "雪 café"\tC:\\probe\\fixture.txt — read\n`).join('');
}

function prepareGit(repo, run) {
  // A fresh Git directory and Git-only environment prevent inherited config or hooks from altering the fixture.
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : os.devNull,
    GIT_ATTR_NOSYSTEM: '1',
  };
  for (const args of [
    ['init', '-q', '--template='],
    ['-c', 'core.autocrlf=false', 'add', '--', 'fixture.txt'],
    ['-c', 'user.name=probe', '-c', 'user.email=probe@invalid', 'commit', '-qm', 'Add probe fixture'],
  ]) {
    const result = run('git', args, { cwd: repo, env, stdio: 'ignore', windowsHide: true, timeout: 15_000 });
    if (result.error || result.status !== 0) throw new Error('fixture-git');
  }
}

function execArgs(repo, model, port) {
  return [
    // D45 keeps the JSONL witness in memory, including the copy Codex would persist by default.
    'exec', '--json', '--ignore-user-config', '--sandbox', 'read-only', '-C', repo, '-m', model, '--ephemeral',
    ...runSandboxArgs(),
    // D47 uses a TOML literal so the direct-tool override passes the cmd.exe argument check.
    '-c', "features.code_mode.direct_only_tool_namespaces=['functions']",
    '-c', 'model_provider=llmbridgeprobe',
    '-c', 'model_providers.llmbridgeprobe.name=llmbridgeprobe',
    '-c', `model_providers.llmbridgeprobe.base_url=http://127.0.0.1:${port}`,
    '-c', 'model_providers.llmbridgeprobe.wire_api=responses',
    '-c', 'model_providers.llmbridgeprobe.requires_openai_auth=true',
    '-c', 'model_providers.llmbridgeprobe.supports_websockets=false',
    '-c', 'features.enable_request_compression=false',
  ];
}

function readEvents(chunks, state) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event?.type === 'turn.completed') state.turnCompleted = true;
    if (event?.type !== 'item.completed' || event.item?.type !== 'command_execution') continue;
    const { aggregated_output: output, command, exit_code: exitCode, status } = event.item;
    state.witnesses.push({ bytes: typeof output === 'string' ? Buffer.from(output, 'utf8') : null, command, exitCode, status });
  }
}

function runCodex(args, repo, state, deps) {
  const spec = codexSpawnSpec(args);
  const child = (deps.spawn ?? spawn)(spec.command, spec.args, {
    ...spec.options, cwd: repo, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const stop = deps.stopCodex ?? stopCodex;

  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    let exited = false;
    let settled = false;
    let failure = null;
    let drainTimer;

    function finish(code, forced = false) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(drainTimer);
      state.codexExit = code;
      if (forced) {
        child.stdin.destroy();
        child.stdout.destroy();
        child.unref();
      }
      try {
        readEvents(chunks, state);
      } catch {
        // A missing event can hide a second command witness, even if another parsed cleanly.
        failure ??= 'codex-output-invalid';
      }
      resolve(state.timedOut ? null : failure);
    }

    function terminate(reason) {
      if (settled) return;
      failure ??= reason;
      if (drainTimer) return;
      drainTimer = setTimeout(() => finish(state.codexExit, true), DRAIN_MS);
      if (!exited && child.pid) stop(child);
    }

    const deadline = setTimeout(() => {
      state.timedOut = true;
      terminate(null);
    }, deps.timeoutMs ?? TIMEOUT_MS);
    child.on('error', () => {
      failure ??= 'codex-spawn';
      finish(null, true);
    });
    child.stdout.on('error', () => terminate('codex-output-io'));
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= MAX_STDOUT_BYTES) chunks.push(chunk);
      else terminate('codex-output-limit');
    });
    child.once('exit', (code) => {
      exited = true;
      state.codexExit = code;
      clearTimeout(deadline);
      // The exit event can precede the final witness, or a descendant can keep the pipe open.
      drainTimer ??= setTimeout(() => {
        failure ??= 'codex-output-incomplete';
        finish(code, true);
      }, DRAIN_MS);
    });
    child.once('close', (code) => finish(code));
    child.stdin.on('error', (error) => {
      // An early CLI refusal already has an exit status and may close stdin before reading the prompt.
      if (error.code !== 'EPIPE') terminate('codex-input-io');
    });
    child.stdin.end(TASK);
  });
}

async function codexVersion(repo, capture) {
  const spec = codexSpawnSpec(['--version']);
  const result = await capture(spec.command, spec.args, { ...spec.options, cwd: repo, timeout: 15_000 });
  if (result.error || result.status !== 0) return null;
  const lines = result.stdout.split(/\r?\n/).map(parseCodexReleaseLine).filter(Boolean);
  return lines.length === 1 ? lines[0].versionLine : null;
}

async function publishRecord(io, attemptDir, file, record) {
  const temporary = path.join(attemptDir, 'record.tmp');
  const handle = await io.open(temporary, 'wx', 0o600);
  let published = false;
  try {
    try {
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
    } finally {
      await handle.close();
    }
    // An exclusive attempt directory gives each invocation a single writer.
    const existing = await io.lstat(file).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing) throw new Error('record-exists');
    await io.rename(temporary, file);
    published = true;
  } finally {
    if (!published) await io.unlink(temporary);
  }
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const stderr = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  const args = argumentsFor(argv);
  const refuse = () => {
    stderr(USAGE);
    return 2;
  };
  if (!args) return refuse();

  const io = deps.fs ?? fs;
  const now = deps.now ?? Date.now;
  const target = args.attemptDir ? path.resolve(args.attemptDir) : null;
  const prefix = path.resolve(deps.tmpRoot ?? os.tmpdir(), 'subscription-loopback-');
  if (unsafeForCmd([args.model, target ?? prefix]) || CONTROL_CHARACTERS.test(target ?? prefix)) return refuse();
  const startedAt = new Date(now()).toISOString();
  let attemptDir;
  try {
    if (target) {
      await io.mkdir(target, { mode: 0o700 });
      attemptDir = target;
    } else {
      attemptDir = await io.mkdtemp(prefix);
    }
  } catch (error) {
    if (target && error.code === 'EEXIST') return refuse();
    stdout('outcome=fail reason=attempt-dir-io record=-');
    return 1;
  }

  const repo = path.join(attemptDir, 'repo');
  const file = path.join(attemptDir, 'record.json');
  const text = fixtureText();
  const state = {
    observations: [], witnesses: [],
    turnCompleted: false, codexExit: null, timedOut: false,
  };
  let repoCreated = false;
  let version = null;
  let failure = null;
  let stage = 'fixture-io';
  try {
    await io.mkdir(repo, { mode: 0o700 });
    repoCreated = true;
    await io.writeFile(path.join(repo, 'fixture.txt'), text, { encoding: 'utf8', flag: 'wx' });
    stage = 'fixture-git';
    prepareGit(repo, deps.runGit ?? spawnSync);
    stage = 'codex-version';
    version = await codexVersion(repo, deps.captureVersion ?? spawnCaptured);
    if (!version) throw new Error(stage);
    stage = 'observer-start';
    const observer = await (deps.startObserver ?? startLoopbackObserver)({
      upstreamBase: args.upstream, onObservation: (observation) => state.observations.push(observation),
    });
    try {
      stage = 'unsafe-codex-args';
      const flags = execArgs(repo, args.model, observer.port);
      if (unsafeForCmd(flags)) throw new Error(stage);
      stage = 'codex-spawn';
      failure = await runCodex(flags, repo, state, deps);
    } finally {
      try {
        await observer.close();
      } catch {
        failure ??= 'observer-close';
      }
    }
  } catch {
    failure ??= stage;
  }

  let exitCode = 1;
  try {
    const verdict = judgeProbe(state);
    if (failure) Object.assign(verdict, { outcome: 'fail', reason: failure });
    await publishRecord(io, attemptDir, file, {
      ...verdict, startedAt, finishedAt: new Date(now()).toISOString(), codexVersion: version,
      codexExit: state.codexExit, timedOut: state.timedOut, turnCompleted: state.turnCompleted,
    });
    stdout(`outcome=${verdict.outcome} reason=${verdict.reason} record=${file}`);
    exitCode = verdict.outcome === 'pass' ? 0 : 1;
  } catch {
    stdout('outcome=fail reason=record-io record=-');
  } finally {
    if (repoCreated) {
      try {
        await io.rm(repo, { recursive: true, force: true });
      } catch {
        exitCode = 1;
        stderr('fixture-cleanup');
      }
    }
  }
  return exitCode;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(() => {
    process.stderr.write('probe-error\n');
    process.exitCode = 1;
  });
}
