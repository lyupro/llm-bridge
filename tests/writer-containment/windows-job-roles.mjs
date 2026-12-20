/** OW-098 D59: Supply independently expiring Windows qualification fixtures. */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { codexSpawnSpec } from '../../src/home/lib/runner/codex-spawn-spec.mjs';
import { callWindowsJob } from './windows-job-client.mjs';
import { REFUSALS } from './windows-job-facts.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const ps = () => join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const pathFor = (dir, key) => join(dir, `${key}.json`);
export const record = (dir, key, value) => writeFileSync(pathFor(dir, key), JSON.stringify(value), 'utf8');
export function read(dir, key) {
  try { return JSON.parse(readFileSync(pathFor(dir, key), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}

export async function awaitFact(deadline, readFact, message) {
  while (Date.now() < deadline) {
    const fact = await readFact();
    if (fact) return fact;
    await sleep(20);
  }
  throw new Error(message);
}

export function tracked(dir, label, command, args, options) {
  const at = Date.now();
  const child = spawn(command, args, { cwd: dir, env: { ...process.env, TEMP: dir, TMP: dir }, ...options, windowsHide: true });
  if (child.pid) record(dir, `${label}.start`, { pid: child.pid, parent: process.pid, at, command });
  child.on('error', (error) => record(dir, `${label}.error`, { message: error.message }));
  child.once('exit', (code, signal) => record(dir, `${label}.exit`, { code, signal, at: Date.now() }));
  return child;
}

function nodeRole(dir, deadline, label, role, rest = [], detached = false) {
  const child = tracked(dir, label, process.execPath, [SCRIPT, dir, String(deadline), role, label, ...rest],
    { detached, stdio: 'ignore' });
  if (detached) child.unref();
  return child;
}

export function startWorker(dir, deadline, mode, native, scenario) {
  return nodeRole(dir, deadline, 'worker', 'worker', [mode, native, scenario], true);
}

export function startChain(dir, deadline) {
  const shim = join(dir, 'fixture shim.cmd');
  const quoted = (value) => {
    if (/["%&|<>^!\r\n]/.test(value)) throw new Error('Unsupported path in fixture command');
    return `"${value}"`;
  };
  writeFileSync(shim, `@echo off\n${quoted(process.execPath)} ${quoted(SCRIPT)} %*\n`, 'utf8');
  const { command, args, options } = codexSpawnSpec([dir, String(deadline), 'mid', 'mid'], process.platform, shim);
  const child = tracked(dir, 'cmd', command, args, { ...options, detached: false, stdio: ['pipe', 'pipe', 'pipe'] });
  const ends = {};
  for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    stream.on('end', () => { ends[name] = Date.now(); });
    stream.resume();
  }
  child.stdin.on('error', () => {});
  child.stdin.end(() => { ends.stdin = Date.now(); });
  child.on('close', (code, signal) => record(dir, 'pipes', { ...ends, code, signal, at: Date.now() }));
  return child;
}

const FIXTURE_NATIVE = String.raw`
using System;
using System.Runtime.InteropServices;
public static class D59Fixture {
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr value);
    [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint rights,bool inherit,int pid);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetProcessTimes(IntPtr p,out long c,out long e,out long k,out long u);
    [DllImport("ntdll.dll")] static extern int NtDuplicateObject(IntPtr p,IntPtr h,IntPtr t,out IntPtr d,uint a,uint f,uint o);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetHandleInformation(IntPtr h,out uint flags);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr p,IntPtr j,out bool member);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr p,uint ms);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr a,string name);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j,int t,IntPtr b,int n);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr j,int t,IntPtr b,int n,out int r);
    [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string s,int rev,out IntPtr d,IntPtr size);
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool SetKernelObjectSecurity(IntPtr h,int info,IntPtr d);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
    static void Check(bool ok,string action) {
        if (!ok) throw new InvalidOperationException(action+" (Win32 "+Marshal.GetLastWin32Error()+")");
    }
    static IntPtr Pin(int pid,long created,uint rights) {
        IntPtr p=OpenProcess(0x101000|rights,false,pid);
        Check(p!=IntPtr.Zero,"pin fixture process");
        long start,e,k,u;
        if (GetProcessTimes(p,out start,out e,out k,out u) && start==created && WaitForSingleObject(p,0)==258) return p;
        CloseHandle(p);
        throw new InvalidOperationException("fixture creation identity or liveness mismatch");
    }
    public static IntPtr Copy(int pid,long created,long handle) {
        IntPtr p=Pin(pid,created,0x40);
        try {
            IntPtr copy;
            int status=NtDuplicateObject(p,new IntPtr(handle),GetCurrentProcess(),out copy,0,0,6);
            if (status!=0) throw new InvalidOperationException("copy fixture job handle "+status);
            return copy;
        } finally { CloseHandle(p); }
    }
    public static bool Inheritable(IntPtr job) {
        uint flags;
        Check(GetHandleInformation(job,out flags),"read fixture handle flags");
        return (flags&1)!=0;
    }
    static bool MemberHandle(IntPtr job,IntPtr process) {
        bool member;
        Check(IsProcessInJob(process,job,out member),"check fixture membership");
        return member;
    }
    public static bool Member(IntPtr job,int pid,long created) {
        IntPtr p=Pin(pid,created,0);
        try { return MemberHandle(job,p); } finally { CloseHandle(p); }
    }
    public static bool SelfMember(IntPtr job) { return MemberHandle(job,GetCurrentProcess()); }
    public static IntPtr Outer() {
        IntPtr job=CreateJobObject(IntPtr.Zero,null);
        Check(job!=IntPtr.Zero,"create outer job");
        int size=IntPtr.Size==8 ? 144 : 112;
        IntPtr buffer=Marshal.AllocHGlobal(size);
        try {
            Marshal.Copy(new byte[size],0,buffer,size);
            Marshal.WriteInt32(buffer,16,0x2000);
            Check(SetInformationJobObject(job,9,buffer,size),"set outer limits");
            Check(AssignProcessToJobObject(job,GetCurrentProcess()),"enroll outer fixture");
            return job;
        } catch { CloseHandle(job); throw; }
        finally { Marshal.FreeHGlobal(buffer); }
    }
    public static int Flags(IntPtr job) {
        int size=IntPtr.Size==8 ? 144 : 112, returned;
        IntPtr buffer=Marshal.AllocHGlobal(size);
        try {
            Check(QueryInformationJobObject(job,9,buffer,size,out returned) && returned==size,"read fixture job limits");
            return Marshal.ReadInt32(buffer,16);
        } finally { Marshal.FreeHGlobal(buffer); }
    }
    public static bool Restrict(int pid) {
        IntPtr sd;
        Check(ConvertStringSecurityDescriptorToSecurityDescriptor("D:P(D;;0x1;;;WD)(A;;GA;;;WD)",1,out sd,IntPtr.Zero),"make fixture DACL");
        try { Check(SetKernelObjectSecurity(GetCurrentProcess(),4,sd),"install fixture DACL"); }
        finally { LocalFree(sd); }
        IntPtr p=OpenProcess(1,false,pid);
        if (p==IntPtr.Zero) return Marshal.GetLastWin32Error()==5;
        CloseHandle(p);
        return false;
    }
}
`;

export async function buildFixture(dir, deadline) {
  const source = join(dir, 'fixture.cs');
  const dll = join(dir, 'fixture.dll');
  writeFileSync(source, FIXTURE_NATIVE, 'utf8');
  const framework = process.arch === 'ia32' ? 'Framework' : 'Framework64';
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
  const child = tracked(dir, 'fixture-compiler', compiler, ['/nologo', '/target:library', `/out:${dll}`, source],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let diagnostics = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { diagnostics += data.toString('utf8'); });
  try {
    const exit = await awaitFact(deadline, () => read(dir, 'fixture-compiler.exit') || read(dir, 'fixture-compiler.error'),
      'Fixture compiler timed out');
    if (exit.code !== 0) throw new Error(exit.message || diagnostics);
    return dll;
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
}

const FIXTURE_PS = String.raw`
$ErrorActionPreference = 'Stop'
function Path-For($key) { Join-Path $spec.dir "$key.json" }
function Read-Fact($key) { Get-Content -Encoding utf8 -LiteralPath (Path-For $key) -Raw | ConvertFrom-Json }
function Record-Fact($key,$data) { [IO.File]::WriteAllText((Path-For $key),(ConvertTo-Json -InputObject $data -Depth 6 -Compress),[Text.UTF8Encoding]::new($false)) }
function Now { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
function Wait-Fact($key) {
    while ((Now) -lt $spec.deadline) {
        if ([IO.File]::Exists((Path-For $key))) { try { return Read-Fact $key } catch {} }
        Start-Sleep -Milliseconds 20
    }
    throw "Missing $key"
}
function Membership($job,$ref) {
    @{ member = [D59Fixture]::Member($job,$ref.pid,[long]$ref.created); flags = [D59Fixture]::Flags($job); inheritable = [D59Fixture]::Inheritable($job) }
}
$job = [IntPtr]::Zero
try {
    $null = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($spec.dll))
    switch ($spec.role) {
        'outer' {
            $job = [D59Fixture]::Outer()
            $start = [Diagnostics.ProcessStartInfo]::new($spec.node, $spec.args)
            $start.UseShellExecute = $false
            $start.CreateNoWindow = $true
            $start.WorkingDirectory = $spec.dir
            $at = Now
            $worker = [Diagnostics.Process]::Start($start)
            Record-Fact 'worker.start' @{pid = $worker.Id; parent = $PID; at = $at; command = $spec.node}
            $request = Wait-Fact 'outer-before'
            Record-Fact 'outer-before-result' (Membership $job $request)
            $request = Wait-Fact 'outer-after'
            if (-not $worker.HasExited) { Record-Fact 'outer-after-result' (Membership $job $request) }
            $null = Wait-Fact 'outer-release'
        }
        'probe' {
            $job = [D59Fixture]::Copy($spec.owner.pid,[long]$spec.owner.created,[long]$spec.handle)
            Record-Fact "$($spec.label).result" @(foreach ($ref in $spec.targets) { Membership $job $ref })
        }
        'holder' {
            $job = [D59Fixture]::Copy($spec.owner.pid,[long]$spec.owner.created,[long]$spec.handle)
            Record-Fact "$($spec.label).ready" @{ outside = -not [D59Fixture]::SelfMember($job) }
            $null = Wait-Fact 'holder-release'
        }
        default {
            $denied = $spec.role -eq 'restricted' -and [D59Fixture]::Restrict($PID)
            Record-Fact "$($spec.label).ready" @{ pid = $PID; denied = $denied }
            while ((Now) -lt $spec.deadline) {
                [IO.File]::AppendAllText((Join-Path $spec.dir "$($spec.label).writes.log"),"$($spec.label) $(Now)"+[Environment]::NewLine)
                Start-Sleep -Milliseconds 40
            }
            Record-Fact "$($spec.label).expired" @{ pid = $PID; at = Now }
        }
    }
} catch {
    Record-Fact "$($spec.label).failure" @{ message = $_.Exception.Message }
    exit 65
} finally {
    if ($job -ne [IntPtr]::Zero) { $null = [D59Fixture]::CloseHandle($job) }
}
`;

export function startNative(dir, deadline, label, role, dll, options = {}) {
  const spec = { dir, deadline, label, role, dll, ...options };
  const init = `$spec = ConvertFrom-Json -InputObject '${JSON.stringify(spec).replaceAll("'", "''")}'\n`;
  const command = Buffer.from(init + FIXTURE_PS, 'utf16le').toString('base64');
  // Windows PowerShell can exit zero without executing its script under DETACHED_PROCESS.
  const child = tracked(dir, label, ps(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.resume();
  let diagnostics = '';
  child.stderr.on('data', (chunk) => { diagnostics = (diagnostics + chunk.toString('utf8')).slice(-4096); });
  child.once('close', () => { if (diagnostics) record(dir, `${label}.stderr`, diagnostics); });
  return child;
}

export function startOuter(dir, deadline, dll) {
  const args = [SCRIPT, dir, String(deadline), 'worker', 'worker', 'nested', dll, 'setup'];
  return startNative(dir, deadline, 'outer', 'outer', dll,
    { node: process.execPath, args: args.map((item) => `"${item}"`).join(' ') });
}

async function refusals(dir, deadline, owner, other) {
  const results = {};
  for (const name of REFUSALS) {
    const at = Date.now();
    const fake = !['stale-time', 'wrong-pid'].includes(name);
    const cutoff = Math.min(deadline, at + (name === 'hang' ? 350 : fake ? 1_500 : 6_000));
    const worker = name === 'wrong-pid' ? { ...owner, pid: other } :
      name === 'stale-time' ? { ...owner, created: String(BigInt(owner.created) - 1n) } : owner;
    const start = (command, args, options) => fake
      ? tracked(dir, name, process.execPath, [SCRIPT, dir, String(deadline), 'reply', name], options)
      : tracked(dir, name, command, args, options);
    try {
      const unexpected = await callWindowsJob({ mode: 'setup', worker }, { cwd: dir, deadline: cutoff, start });
      results[name] = { refused: false, unexpected };
      break;
    } catch (error) {
      const exit = await awaitFact(Math.min(deadline, cutoff + 350), () => read(dir, `${name}.exit`), 'Refused helper did not exit');
      results[name] = { refused: true, helperEnded: true, workload: false, diagnostic: error.message, exit,
        elapsedMs: Date.now() - at, boundMs: cutoff - at + 350 };
    }
  }
  record(dir, 'refusals', results);
}

async function runWorker(dir, deadline, mode, dll, scenario) {
  const grant = await awaitFact(deadline, () => read(dir, 'grant'), 'Worker received no identity grant');
  const worker = grant.worker;
  if (worker.pid !== process.pid) throw new Error('Worker identity addressed another process');
  if (mode === 'refusals') { await refusals(dir, deadline, worker, grant.other); return; }
  const start = (label, ...args) => {
    const child = tracked(dir, label, ...args);
    if (label === 'settle-helper') {
      let diagnostics = '';
      child.stderr.on('data', (chunk) => {
        diagnostics = (diagnostics + chunk.toString('utf8')).slice(-2048);
        if (diagnostics.includes('D59 settle duplicate verified') && !read(dir, 'settle-helper.pinned')) {
          record(dir, 'settle-helper.pinned', { pid: child.pid, at: Date.now() });
        }
      });
    }
    return child;
  };
  const call = (label, data, cutoff) => callWindowsJob({ worker, ...data }, {
    cwd: dir, deadline: cutoff, start: (...args) => start(label, ...args),
  });
  let setup;
  try {
    setup = await call('setup', { mode: 'setup' }, Math.min(deadline - 500, Date.now() + 6_000));
    record(dir, 'setup', setup);
  } catch (error) {
    record(dir, 'setup-refusal', { message: error.message, helper: error.helper });
    return;
  }
  const work = await awaitFact(deadline, () => read(dir, 'work') || read(dir, 'release'), 'No workload order');
  if (!read(dir, 'work') && work.release) return;
  if (scenario === 'chain') startChain(dir, deadline);
  if (['clean-end', 'leftovers', 'same-name'].includes(scenario)) nodeRole(dir, deadline, 'writer', 'writer', [], true);
  if (['leftovers', 'same-name'].includes(scenario)) nodeRole(dir, deadline, 'writer-two', 'writer', [], true);
  if (scenario === 'same-name') startNative(dir, deadline, 'sibling', 'writer', dll);
  if (scenario === 'cannot-end') startNative(dir, Math.min(deadline, Date.now() + 6_500), 'sibling', 'restricted', dll);
  if (scenario === 'birth-race') nodeRole(dir, deadline, 'writer', 'race', [], true);
  const order = await awaitFact(deadline, () => read(dir, 'settle') || read(dir, 'release'), 'No terminal order');
  if (!order.release) {
    try { record(dir, 'settled', await call('settle-helper', { mode: 'settle', handle: setup.result.handle,
      graceMs: order.graceMs }, order.deadline)); }
    catch (error) { record(dir, 'settle-refusal', { message: error.message, helper: error.helper }); }
    await awaitFact(deadline, () => read(dir, 'release'), 'Worker received no release');
  }
}

async function roleMain([dir, deadlineText, role, label, ...args]) {
  const deadline = Number(deadlineText);
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now() || deadline - Date.now() > 39_000) {
    throw new Error('Fixture requires an absolute expiry within 39 seconds');
  }
  const watchdog = setTimeout(() => process.exit(90), deadline - Date.now());
  record(dir, `${label}.entered`, { pid: process.pid, parent: process.ppid, at: Date.now(), executable: process.execPath });
  try {
    if (role === 'worker') await runWorker(dir, deadline, ...args);
    else if (role === 'mid') {
      nodeRole(dir, deadline, 'leaf', 'writer', [], true);
      await awaitFact(deadline, () => read(dir, 'close-chain'), 'Chain release missing');
    } else if (role === 'writer' || role === 'race') {
      let births = 0;
      while (Date.now() < deadline && !existsSync(pathFor(dir, 'end-writer'))) {
        appendFileSync(join(dir, `${label}.writes.log`), `${label} ${Date.now()}\n`, 'utf8');
        if (role === 'race' && births < 3 && (births === 0 || read(dir, 'settle-helper.start'))) {
          nodeRole(dir, deadline, `birth-${++births}`, 'writer', [], true);
        }
        await sleep(role === 'race' ? 120 : 40);
      }
      record(dir, `${label}.natural`, { at: Date.now() });
    } else if (role === 'reply') {
      const pending = [];
      for await (const chunk of process.stdin) pending.push(chunk);
      const request = JSON.parse(Buffer.concat(pending));
      if (label === 'hang') await sleep(deadline - Date.now());
      else if (label === 'killed') process.kill(process.pid, 'SIGKILL');
      else if (label === 'truncated') process.stdout.write('{"version":1');
      else recordWrongChallenge(request);
    } else throw new Error('Unknown fixture role');
  } catch (error) {
    record(dir, `${label}.failure`, { message: error.message });
    process.exitCode = 65;
  } finally { clearTimeout(watchdog); }
}

function recordWrongChallenge(request) {
  const reply = { ...request, challenge: '0'.repeat(64), helper: { pid: process.pid, created: request.worker.created },
    result: { status: 'ready', handle: '9007199254740993', member: true, inheritable: false, flags: 8192 },
    metrics: { startupMs: 1, compileMs: 1, nativeMs: 1, cpuMs: 1, compilerCpuMs: 1, peakBytes: 1, processStarts: 2 } };
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}

if (resolve(process.argv[1] ?? '') === SCRIPT) await roleMain(process.argv.slice(2));
