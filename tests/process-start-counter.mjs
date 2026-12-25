/** Counts OW-149 process queries at the subprocess boundary in the command's own process. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const executable = (command) => String(command).split(/[\\/]/).at(-1).toLowerCase().replace(/\.exe$/, '');
const powerShell = (program) => program === 'powershell' || program === 'pwsh';

function query(program, args) {
  if (program === 'ps') {
    if (!args.some((arg) => /(?:^|,)lstart(?:=|,|$)/i.test(arg))) return null;
    if (args.includes('-e')) return { kind: 'listing' };
    if (args.includes('pid=')) return { kind: 'targeted' };
    return { kind: 'single', pid: Number(args[args.indexOf('-p') + 1]) };
  }
  if (!powerShell(program)) return null;
  const script = args.join(' ');
  if (!/\b(?:Get-Process|Win32_Process)\b/i.test(script)) return null;
  const target = /\bGet-Process\s+-Id\s+(\d+|\$\w+)\b/i.exec(script)?.[1];
  if (!target) return { kind: 'listing' };
  if (target.startsWith('$')) return { kind: 'targeted' };
  return { kind: 'single', pid: Number(target) };
}

function listingTime(value, windows) {
  const date = new Date(value);
  if (windows) return date.toISOString().replace(/Z$/, '0000Z');
  const [weekday, day, month, year, time] = date.toUTCString().replace(',', '').split(' ');
  return `${weekday} ${month} ${day.padStart(2, ' ')} ${time} ${year}`;
}

export function installProcessStartCounter({ starts, fail = false, onStart }) {
  const { spawnSync, spawn } = childProcess;
  const calls = [];
  function answer(command, args) {
    const program = executable(command);
    const request = query(program, Array.isArray(args) ? args : []);
    if (!request) {
      // Other PowerShell work (such as an ACL check) cannot start a real PowerShell here either.
      if (powerShell(program)) {
        return { status: 1, stdout: '', stderr: 'PowerShell blocked by process-start fixture' };
      }
      return null;
    }
    calls.push({ ...request, stack: new Error().stack });
    onStart?.(request);
    const windows = powerShell(program);
    const value = request.kind === 'single' ? starts.get(request.pid) : undefined;
    const stdout = request.kind === 'single'
      ? (value === undefined ? '' : `${new Date(value).toISOString()}\n`)
      : [...starts].map(([pid, start]) => `${pid} ${listingTime(start, windows)}\n`).join('');
    // Include rows even on failure to prove a nonzero exit cannot publish partial evidence.
    return { status: fail ? 1 : 0, stdout, stderr: fail ? 'fixture process query failed' : '' };
  }
  childProcess.spawnSync = (command, ...args) => answer(command, args[0]) ?? spawnSync(command, ...args);
  childProcess.spawn = (command, ...args) => {
    const result = answer(command, args[0]);
    if (!result) return spawn(command, ...args);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => true;
    setImmediate(() => {
      child.emit('spawn');
      child.stdout.end(result.stdout);
      child.stderr.end(result.stderr);
      child.emit('exit', result.status, null);
      setImmediate(() => child.emit('close', result.status, null));
    });
    return child;
  };
  syncBuiltinESMExports();
  return {
    calls,
    restore() {
      childProcess.spawnSync = spawnSync;
      childProcess.spawn = spawn;
      syncBuiltinESMExports();
    },
  };
}

export function countProcessStarts(t, options) {
  const counter = installProcessStartCounter(options);
  t.after(counter.restore);
  return counter.calls;
}

export function isolatedCommandTest(test, url, name, check) {
  if (process.argv[2] === '--process-budget-case') {
    if (process.argv[3] === name) test(name, (t) => check(t, [process.ppid, Number(process.argv[4])]));
    return;
  }
  test(name, async () => {
    // Each command has its own process-wide slot, just as on the public CLI.
    const { isolatedNodeArgs, makeAccountProfile } = await import('./account-root/launch.mjs');
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const args = isolatedNodeArgs(makeAccountProfile(), [
      fileURLToPath(url), '--process-budget-case', name, String(process.ppid),
    ]);
    const result = childProcess.spawnSync(process.execPath, args, {
      env, encoding: 'utf8', windowsHide: true, timeout: 20_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr + result.stdout);
  });
}
