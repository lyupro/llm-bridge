/** Qualifies the Plan_84 D9 scripted provider with one isolated OpenCode 2.4.5 turn. */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { rehearsalEnv } from './host-tool-opencode-env.mjs';
import { startScriptedProvider, writeRehearsalConfig } from './host-tool-opencode-provider.mjs';
import { parseOpenCodeStream } from './host-tool-opencode-stream.mjs';

const REQUIRED_VERSION = '2.4.5';
const RUN_TIMEOUT_MS = 120_000;
const VERSION_TIMEOUT_MS = 10_000;
const STOP_GRACE_MS = 5_000;
const PLUGIN_DIR = fileURLToPath(new URL('./host-tool-opencode', import.meta.url));
const STUB_MODULE = new URL('../../tests/release-check/fixtures/host-tool-claude/stub-cli.mjs', import.meta.url);
const ROLE = 'codex-scout';
const MARKER = 'Plan_84 D9 rehearsal complete.';
const FOREIGN_INSTRUCTION_SENTINEL = 'PLAN84-FOREIGN-INSTRUCTION-SENTINEL';

async function executablePath(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw new TypeError('OpenCode executable must be an absolute path.');
  }
  const info = await stat(file).catch((error) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return null;
  });
  if (!info?.isFile()) throw new TypeError('OpenCode executable must be an existing file.');
  return realpath(file);
}

async function createCase(parent, onCase) {
  const root = await mkdtemp(path.join(parent, 'plan84-opencode-'));
  onCase?.(root);
  const dirs = {
    project: path.join(root, 'project'),
    configHome: path.join(root, 'config'),
    dataHome: path.join(root, 'data'),
    cacheHome: path.join(root, 'cache'),
    stateHome: path.join(root, 'state'),
    home: path.join(root, 'home'),
    captureDir: path.join(root, 'capture'),
  };
  await Promise.all(Object.values(dirs).map((dir) => mkdir(dir)));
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
  return {
    root, ...dirs,
    configPath: path.join(dirs.project, 'opencode.json'),
    taskFile: path.join(dirs.project, 'probe order.md'),
    stubCli: path.join(root, 'stub-cli.mjs'),
    stubArgv: path.join(dirs.captureDir, 'stub-argv.jsonl'),
  };
}

async function writeProbeInputs(tree) {
  // D9 orders live outside Git, so the task validator needs the disposable project explicitly.
  await writeFile(tree.taskFile, [
    'order id: plan84-d9-qualify',
    `repository: ${tree.project}`,
    '',
    '## Goal',
    'Confirm that the rehearsal tool runs.',
    '',
    '## Questions',
    '- Did the rehearsal tool run?',
    '',
  ].join('\n'), 'utf8');
  // Only the stub needs this witness variable. Keep it out of the OpenCode environment.
  await writeFile(tree.stubCli, [
    `process.env.HOST_TOOL_STUB_ARGV = ${JSON.stringify(tree.stubArgv)};`,
    `await import(${JSON.stringify(STUB_MODULE.href)});`,
    '',
  ].join('\n'), 'utf8');
}

function stopWindowsTree(child, { cwd, env }) {
  const system32 = path.join(env.SystemRoot ?? env.windir, 'System32');
  const options = { cwd, env, windowsHide: true, timeout: 10_000, encoding: 'utf8' };
  const killed = spawnSync(path.join(system32, 'taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], options);
  if (killed.status === 0) return null;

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
foreach ($processId in [RehearsalProcessTree]::LeavesFirst(${child.pid})) {
  $target = Get-Process -Id $processId -ErrorAction SilentlyContinue
  if (!$target) { continue }
  try { $target.Kill() } catch { if (!$target.HasExited) { throw } }
  if (!$target.WaitForExit(2000)) { throw "Process $processId did not exit after termination." }
}
exit 0
`;
  const fallback = spawnSync(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
  ], options);
  if (fallback.status === 0) return null;
  child.kill();
  return fallback.error?.message || fallback.stderr?.trim() || 'Windows process tree termination failed.';
}

function stopTree(child, options) {
  try {
    if (process.platform === 'win32') return stopWindowsTree(child, options);
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') return error.message;
  }
  return null;
}

async function invoke(command, args, { cwd, env, stdoutPath, stderrPath, timeoutMs }) {
  const descriptors = [];
  let deadline;
  let stopDeadline;
  let timedOut = false;
  let stopError;
  try {
    descriptors.push(openSync(stdoutPath, 'wx'));
    descriptors.push(openSync(stderrPath, 'wx'));
    const child = spawn(command.file, [...command.prefix, ...args], {
      cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['ignore', ...descriptors],
    });
    const exited = once(child, 'exit').then(([status]) => status);
    const deadlineResult = new Promise((resolve) => {
      deadline = setTimeout(() => {
        timedOut = true;
        stopError = stopTree(child, { cwd, env });
        stopDeadline = setTimeout(() => {
          child.unref();
          stopError ??= 'The executable did not exit after termination.';
          resolve(null);
        }, STOP_GRACE_MS);
      }, timeoutMs);
    });
    const status = await Promise.race([exited, deadlineResult]);
    return { status, timedOut, error: stopError };
  } catch (error) {
    return { status: null, timedOut, error: error.message };
  } finally {
    clearTimeout(deadline);
    clearTimeout(stopDeadline);
    for (const fd of descriptors) closeSync(fd);
  }
}

async function readWitness(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }
}

function findForeignInstructions(requests) {
  const claudeHome = path.join(os.homedir(), '.claude').replaceAll('\\', '/');
  // Match JSON-escaped paths, including Windows backslashes, without exposing either spelling.
  const homeSpellings = [claudeHome, claudeHome.replaceAll('/', '\\')]
    .map((spelling) => JSON.stringify(spelling).slice(1, -1).toLowerCase());
  const reasons = new Set();
  for (const { body } of requests) {
    const text = JSON.stringify(body);
    if (text.includes(FOREIGN_INSTRUCTION_SENTINEL)) reasons.add('sentinel');
    const lowerText = text.toLowerCase();
    if (homeSpellings.some((spelling) => lowerText.includes(spelling))) reasons.add('operator-claude-home');
    if (text.includes('CLAUDE.md')) reasons.add('claude-md');
  }
  return [...reasons];
}

async function evaluate(tree, requests, { versionOk, status, timedOut, error }) {
  const stream = await readWitness(path.join(tree.captureDir, 'stdout.jsonl'));
  const { pairs, problems, sessionId } = parseOpenCodeStream(stream);
  const [call] = pairs;
  const launches = (await readWitness(tree.stubArgv)).split(/\r?\n/u).filter(Boolean);
  const attempts = (await readdir(tree.captureDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('attempt-'));
  const stubStdout = attempts.length === 1
    ? await readWitness(path.join(tree.captureDir, attempts[0].name, 'stdout.txt'))
    : '';
  const completed = pairs.length === 1 && call.status === 'completed';
  const cleanStream = problems.length === 0;
  // D9 text arrives as text parts, with lifecycle events allowed after the last text part.
  const events = cleanStream ? stream.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line)) : [];
  const lastText = events.findLast((event) => event?.type === 'text')?.part?.text;
  const toolCalls = requests.filter(({ kind }) => kind === 'tool-call');
  const continuations = requests.filter(({ kind }) => kind === 'continuation');
  const titleRequests = requests.filter(({ kind }) => kind === 'title').length;
  const mismatches = requests.filter(({ kind }) => kind === 'mismatch');
  const offered = toolCalls[0]?.body?.tools;
  const verdict = {
    versionOk,
    providerRequests: requests.length,
    titleRequests,
    toolOffered: Array.isArray(offered) && offered.some((tool) =>
      tool?.type === 'function' && tool.function?.name === 'run'),
    stubLaunches: launches.length,
    toolCompleted: completed && stubStdout !== '' && call.resultText.includes(stubStdout),
    continuationSeen: continuations.some(({ toolContent }) =>
      (typeof toolContent === 'string' || Array.isArray(toolContent)) && toolContent.length > 0),
    finalText: typeof lastText === 'string' && lastText.trimEnd().endsWith(MARKER),
    mismatches: mismatches.flatMap(({ mismatch }) => mismatch === undefined ? [] : [mismatch]),
    foreignInstructions: findForeignInstructions(requests),
    timedOut,
  };
  const qualified = versionOk && status === 0 && !timedOut && !error && cleanStream
    && sessionId !== null && !events.some((event) => event?.type === 'error')
    && toolCalls.length === 1 && continuations.length === 1 && titleRequests <= 1 && mismatches.length === 0
    && verdict.foreignInstructions.length === 0
    && verdict.toolOffered && verdict.stubLaunches === 1
    && verdict.toolCompleted && verdict.continuationSeen && verdict.finalText;
  return { ...verdict, qualified, ...(error ? { error } : {}) };
}

export async function qualifyOpenCode({ opencodeExecutable, baseEnv = process.env, onCase, test }) {
  if (test && (opencodeExecutable !== undefined || !test.stub || !path.isAbsolute(test.tree ?? ''))) {
    throw new TypeError('Tests require an absolute stub path and an isolated test tree.');
  }
  const command = test
    ? { file: process.execPath, prefix: [await executablePath(test.stub)] }
    : { file: await executablePath(opencodeExecutable), prefix: [] };
  const timeoutMs = test?.timeoutMs ?? RUN_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid run timeout.');
  // Isolate the same executable during version preflight, before opening the provider.
  const tree = await createCase(test?.tree ?? os.tmpdir(), onCase);
  const env = rehearsalEnv(baseEnv, tree);
  const childEnv = test ? {
    ...env,
    FAKE_OPENCODE_VERSION: test.version,
    FAKE_OPENCODE_MODE: test.mode,
    FAKE_OPENCODE_FOREIGN_INSTRUCTION: JSON.stringify(test.foreignInstruction),
  } : env;
  const invokeCase = (args, name, timeout) => invoke(command, args, {
    cwd: tree.project, env: childEnv, timeoutMs: timeout,
    stdoutPath: path.join(tree.captureDir, name),
    stderrPath: path.join(tree.captureDir, `${name}.stderr.txt`),
  });
  const version = await invokeCase(['--version'], 'version.txt', VERSION_TIMEOUT_MS);
  const versionText = (await readWitness(path.join(tree.captureDir, 'version.txt'))).trim();
  const versionOk = version.status === 0 && !version.timedOut
    && [REQUIRED_VERSION, `opencode v${REQUIRED_VERSION}`].includes(versionText);
  if (!versionOk) {
    const error = version.timedOut ? 'OpenCode version check timed out.'
      : version.error ?? `OpenCode must report version ${REQUIRED_VERSION}.`;
    return { root: tree.root, verdict: await evaluate(tree, [], { ...version, versionOk, error }) };
  }

  await writeProbeInputs(tree);
  const provider = await startScriptedProvider({
    toolArguments: { role: ROLE, task_file: tree.taskFile }, finalText: MARKER,
  });
  let run;
  try {
    const { model } = await writeRehearsalConfig(tree.project, {
      baseURL: provider.baseURL, providerId: 'plan84', modelId: 'probe', plugins: [PLUGIN_DIR],
    });
    run = await invokeCase(
      ['run', '--standalone', '--format', 'json', '--model', model, 'Run the rehearsal tool.'],
      'stdout.jsonl', timeoutMs,
    );
  } finally {
    await provider.close();
  }
  if (run.timedOut) {
    const reason = `OpenCode run timed out after ${timeoutMs} ms.`;
    run.error = run.error ? `${reason} ${run.error}` : reason;
  } else if (run.status !== 0) {
    run.error ??= `OpenCode run exited with status ${run.status}.`;
  }
  return { root: tree.root, verdict: await evaluate(tree, provider.requests, { ...run, versionOk }) };
}

async function main(args) {
  const { values } = parseArgs({ args, options: { 'opencode-executable': { type: 'string' } } });
  const { verdict } = await qualifyOpenCode({
    opencodeExecutable: values['opencode-executable'],
    onCase: (root) => console.error(`Rehearsal tree ${root}`),
  });
  console.log(JSON.stringify(verdict));
  return verdict.qualified ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
