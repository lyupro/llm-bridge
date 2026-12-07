/** Creates and supervises an isolated Plan_84 OpenCode case. */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runLine } from '../../src/home/lib/run-receipts.mjs';
import { rehearsalEnv } from './host-tool-opencode-env.mjs';

const STOP_GRACE_MS = 5_000;
const POLL_INTERVAL_MS = 25;
const STUB_MODULE = new URL('../../tests/release-check/fixtures/host-tool-claude/stub-cli.mjs', import.meta.url);
export const FOREIGN_INSTRUCTION_SENTINEL = 'PLAN84-FOREIGN-INSTRUCTION-SENTINEL';

async function resolveDataRoot(dataRoot) {
  if (typeof dataRoot !== 'string' || !path.isAbsolute(dataRoot)) {
    throw new TypeError('dataRoot must be an absolute path.');
  }
  const resolved = await realpath(dataRoot).catch((error) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return null;
  });
  if (resolved === null || !(await stat(resolved)).isDirectory()) {
    throw new TypeError('dataRoot must be an existing directory.');
  }
  return resolved;
}

export async function createCaseTree(parent, { dataRoot, onCase, hold, transformStubReceipt } = {}) {
  // Plan_84 journal 2026-12-06 ~23:51 chose one data root for history and fresh case artifacts outside it.
  const sharedData = dataRoot === undefined ? undefined : await resolveDataRoot(dataRoot);
  if (sharedData !== undefined) {
    const relativeParent = path.relative(sharedData, await realpath(parent));
    if (!path.isAbsolute(relativeParent) && relativeParent.split(path.sep)[0] !== '..') {
      throw new TypeError('The case parent must be outside dataRoot.');
    }
  }
  const root = await mkdtemp(path.join(parent, 'plan84-opencode-'));
  onCase?.(root);
  const dirs = {
    project: path.join(root, 'project'),
    configHome: path.join(root, 'config'),
    cacheHome: path.join(root, 'cache'),
    stateHome: path.join(root, 'state'),
    home: path.join(root, 'home'),
    captureDir: path.join(root, 'capture'),
    runsRoot: path.join(root, 'runs'),
  };
  await Promise.all(Object.values(dirs).map((dir) => mkdir(dir)));
  const dataHome = sharedData ?? path.join(root, 'data');
  if (sharedData === undefined) await mkdir(dataHome);
  const claudeHome = path.join(dirs.home, '.claude');
  const skillDir = path.join(claudeHome, 'skills', 'plan84-sentinel');
  await mkdir(skillDir, { recursive: true });
  await Promise.all([
    writeFile(path.join(claudeHome, 'CLAUDE.md'), `${FOREIGN_INSTRUCTION_SENTINEL}\n`, 'utf8'),
    writeFile(path.join(skillDir, 'SKILL.md'), [
      '---',
      'name: plan84-sentinel',
      `description: ${FOREIGN_INSTRUCTION_SENTINEL}`,
      '---',
      FOREIGN_INSTRUCTION_SENTINEL,
      '',
    ].join('\n'), 'utf8'),
  ]);
  const tree = {
    root, ...dirs, dataHome,
    configPath: path.join(dirs.project, 'opencode.json'),
    taskFile: path.join(dirs.project, 'probe order.md'),
    stubCli: path.join(root, 'stub-cli.mjs'),
    stubArgv: path.join(dirs.captureDir, 'stub-argv.jsonl'),
  };
  if (hold) {
    tree.stubRelease = path.join(tree.captureDir, 'stub-release');
    tree.stubReceipt = runLine(path.join(tree.runsRoot, 'interrupt-run'), 'plan84-interrupt');
  }
  // The stub gets its case paths here so the OpenCode environment keeps the D9 allowlist.
  await writeFile(tree.stubCli, [
    `process.env.LLM_BRIDGE_RUNS_ROOT = ${JSON.stringify(tree.runsRoot)};`,
    `process.env.HOST_TOOL_STUB_ARGV = ${JSON.stringify(tree.stubArgv)};`,
    ...(hold ? [
      `process.env.HOST_TOOL_STUB_RECEIPT = ${JSON.stringify(
        transformStubReceipt ? transformStubReceipt(tree.stubReceipt) : tree.stubReceipt,
      )};`,
      `process.env.HOST_TOOL_STUB_RELEASE = ${JSON.stringify(tree.stubRelease)};`,
    ] : []),
    `await import(${JSON.stringify(STUB_MODULE.href)});`,
    '',
  ].join('\n'), 'utf8');
  return tree;
}

function stopWindowsTree(pid, { cwd, env, stopBy = Infinity }, killChild) {
  const system32 = path.join(env.SystemRoot ?? env.windir, 'System32');
  const options = () => ({
    cwd, env, windowsHide: true, encoding: 'utf8',
    timeout: Math.max(1, Math.min(10_000, Math.ceil(stopBy - performance.now()))),
  });
  const killed = spawnSync(path.join(system32, 'taskkill.exe'), ['/pid', String(pid), '/T', '/F'], options());
  if (killed.status === 0) return null;
  if (performance.now() >= stopBy) {
    killChild();
    return 'Windows process tree termination exceeded the stop grace.';
  }

  // The D9 sandbox can deny taskkill's WMI query while allowing a native process snapshot.
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class RehearsalProcessTree {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Entry {
    public uint Size, Usage, Pid;
    public IntPtr Heap;
    public uint Module, Threads, Parent;
    public int Priority;
    public uint Flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool Process32First(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool Process32Next(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  public static uint[] LeavesFirst(uint root) {
    var children = new Dictionary<uint, List<uint>>();
    var snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) throw new Win32Exception();
    try {
      var entry = new Entry { Size = (uint)Marshal.SizeOf(typeof(Entry)) };
      if (!Process32First(snapshot, ref entry)) throw new Win32Exception();
      do {
        List<uint> siblings;
        if (!children.TryGetValue(entry.Parent, out siblings)) {
          children[entry.Parent] = siblings = new List<uint>();
        }
        siblings.Add(entry.Pid);
      } while (Process32Next(snapshot, ref entry));
      if (Marshal.GetLastWin32Error() != 18) throw new Win32Exception();
    } finally { CloseHandle(snapshot); }
    var tree = new List<uint> { root };
    var seen = new HashSet<uint>(tree);
    for (int i = 0; i < tree.Count; i++) {
      List<uint> direct;
      if (!children.TryGetValue(tree[i], out direct)) continue;
      foreach (uint pid in direct) if (seen.Add(pid)) tree.Add(pid);
    }
    tree.Reverse();
    return tree.ToArray();
  }
}
'@
foreach ($processId in [RehearsalProcessTree]::LeavesFirst(${pid})) {
  $target = Get-Process -Id $processId -ErrorAction SilentlyContinue
  if (!$target) { continue }
  try { $target.Kill() } catch { if (!$target.HasExited) { throw } }
  if (!$target.WaitForExit(2000)) { throw "Process $processId did not exit after termination." }
}
exit 0
`;
  const fallback = spawnSync(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
  ], options());
  if (fallback.status === 0) return null;
  killChild();
  return fallback.error?.message || fallback.stderr?.trim() || 'Windows process tree termination failed.';
}

function stopTree(pid, options, killChild = () => process.kill(pid, 'SIGKILL')) {
  try {
    if (process.platform === 'win32') return stopWindowsTree(pid, options, killChild);
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
      if (!options.groupOnly) process.kill(pid, 'SIGKILL');
    }
  } catch (error) {
    if (error.code !== 'ESRCH') return error.message;
  }
  return null;
}

export async function invokeCase(command, tree, args, { env, name, timeoutMs, supervise }) {
  const cwd = tree.project;
  const stdoutPath = path.join(tree.captureDir, name);
  const stderrPath = path.join(tree.captureDir, `${name}.stderr.txt`);
  const descriptors = [];
  let deadline;
  let stopDeadline;
  let timedOut = false;
  let exitUnconfirmed = false;
  let stopError;
  try {
    descriptors.push(openSync(stdoutPath, 'wx'));
    descriptors.push(openSync(stderrPath, 'wx'));
    const child = spawn(command.file, [...command.prefix, ...args], {
      cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['ignore', ...descriptors],
    });
    const exited = once(child, 'exit');
    let stop;
    const deadlineResult = new Promise((resolve) => {
      stop = () => {
        const stopBy = supervise ? performance.now() + STOP_GRACE_MS : undefined;
        stopError = stopTree(child.pid, { cwd, env, stopBy }, () => child.kill());
        stopDeadline = setTimeout(() => {
          exitUnconfirmed = true;
          child.unref();
          stopError ??= 'The executable did not exit after termination.';
          resolve(null);
        }, stopBy === undefined ? STOP_GRACE_MS : Math.max(0, stopBy - performance.now()));
      };
    });
    if (supervise) {
      // Review 2026-12-07_151857_plan84-s4c3b5b-interrupt-review-20261207 (Plan_84 ~15:40):
      // on failure the POSIX group can still own descendants after its leader exits.
      let cutAccepted = false;
      try {
        cutAccepted = await supervise(child, exited.catch(() => null));
      } finally {
        if (child.pid !== undefined) {
          if (child.exitCode === null && child.signalCode === null) {
            stop();
            await Promise.race([exited, deadlineResult]);
          } else if (!cutAccepted && process.platform !== 'win32') {
            stopError = stopTree(child.pid, { cwd, env, groupOnly: true });
          }
        }
      }
    } else {
      deadline = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
    }
    const exit = await Promise.race([exited, deadlineResult]);
    const status = exit?.[0] ?? null;
    return { status, timedOut, error: stopError, exitUnconfirmed };
  } catch (error) {
    return { status: null, timedOut, error: error.message };
  } finally {
    clearTimeout(deadline);
    clearTimeout(stopDeadline);
    for (const fd of descriptors) closeSync(fd);
  }
}

export async function readWitness(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }
}

export function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'EPERM') return true;
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function livePids(witness, afterFailure) {
  const pids = new Set();
  for (const line of witness.split(/\r?\n/u).filter(Boolean)) {
    try {
      const { pid, role } = JSON.parse(line);
      if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid
          || typeof role !== 'string' || role === '') {
        throw new Error('Invalid process witness entry.');
      }
      pids.add(pid);
    } catch (error) {
      if (!afterFailure) throw error;
    }
  }
  return [...pids].filter(pidIsAlive);
}

export async function waitForQuiet(tree, { timeoutMs, afterFailure = false }) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid quiet timeout.');
  const file = path.join(tree.captureDir, 'pids.jsonl');
  const deadline = performance.now() + timeoutMs;
  const stopping = new Set();
  let cleanup;
  // Advisor 2026-12-06_235223_plan84-s4c3b-rehearsal-20261206 found detached writers
  // can outlive OpenCode. A worker can record a new PID between our read and its exit.
  for (;;) {
    const witness = await readWitness(file);
    const live = livePids(witness, afterFailure);
    if (live.length === 0 && witness === await readWitness(file)) {
      if (!cleanup || afterFailure) return { quiet: true };
      break;
    }
    const now = performance.now();
    if (now >= deadline) {
      cleanup ??= {
        deadline: now + STOP_GRACE_MS,
        cwd: tree.project,
        env: rehearsalEnv(process.env, tree),
      };
      for (const pid of live) {
        if (stopping.has(pid) || !pidIsAlive(pid)) continue;
        stopping.add(pid);
        stopTree(pid, afterFailure ? { ...cleanup, stopBy: cleanup.deadline } : cleanup);
      }
      if (now >= cleanup.deadline) {
        if (afterFailure) return { quiet: live.every((pid) => !pidIsAlive(pid)) };
        break;
      }
    }
    await delay(Math.min(POLL_INTERVAL_MS, (cleanup?.deadline ?? deadline) - now));
  }
  return { quiet: false, stopped: [...stopping].filter((pid) => !pidIsAlive(pid)).length };
}
