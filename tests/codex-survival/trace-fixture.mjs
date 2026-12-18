/** OW-098 D57: Supply disposable process ancestry, pipe endpoints, and file witnesses. */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexSpawnSpec, unsafeForCmd } from '../../src/home/lib/runner/codex-spawn-spec.mjs';

const script = fileURLToPath(import.meta.url);
const chain = ['chain', 'worker-death'];
const pipe = ['pipe-holder', 'pipe-free', 'inspection-harmless'];

export function writeShim(dir) {
  const shim = join(dir, 'fixture shim.cmd');
  if (unsafeForCmd([process.execPath, script], shim)) throw new Error('Unsafe fixture command path');
  writeFileSync(shim, `@echo off\n"${process.execPath}" "${script}" %*\n`, 'utf8');
  return shim;
}

function run([dir, deadlineText, name, role, shim]) {
  const deadline = Number(deadlineText);
  if (!isAbsolute(dir) || !Number.isSafeInteger(deadline) || deadline <= Date.now() ||
      deadline > Date.now() + 60_000 || ![...chain, ...pipe].includes(name) ||
      !['worker', 'shim', 'wrapper', 'leaf'].includes(role)) throw new Error('Invalid bounded trace fixture');
  const record = (file, value) => writeFileSync(join(dir, `${file}.json`), JSON.stringify(value), 'utf8');
  const mark = (file, value = {}) => record(file, { pid: process.pid, at: Date.now(), ...value });
  const args = (next) => [dir, deadlineText, name, next, shim];
  const options = { cwd: dir, detached: true, stdio: 'ignore', windowsHide: true };
  const expiry = setTimeout(() => { mark(`${role}.expired`); process.exit(90); }, deadline - Date.now());
  mark(`${role}.entered`, { parent: process.ppid });

  function start(next, executable, argv, launchOptions = {}) {
    const requestedAt = Date.now();
    const child = spawn(executable, argv, { ...options, ...launchOptions });
    if (child.pid) record(`${next}.launch`, { pid: child.pid, parent: process.pid, requestedAt, executable });
    child.on('error', (error) => mark(`${next}.error`, { message: error.message }));
    child.on('exit', (code, signal) => mark(`${next}.exit`, { child: child.pid, code, signal }));
    return child;
  }

  function untilReleased(action) {
    const timer = setInterval(() => {
      if (!existsSync(join(dir, 'release'))) return;
      clearInterval(timer);
      action();
    }, 15);
  }

  if (role === 'leaf') {
    let count = 0;
    const tick = () => appendFileSync(join(dir, 'leaf.log'), `${++count}\n`, 'utf8');
    tick();
    const writer = setInterval(tick, 45);
    untilReleased(() => { clearInterval(writer); clearTimeout(expiry); process.exit(0); });
    return;
  }
  if (chain.includes(name)) {
    if (role === 'worker') {
      const { command, args: argv, options: spawnOptions } = codexSpawnSpec(args('shim'), process.platform, shim);
      // Same spawn as src/home/lib/runner/codex-cmd.mjs: piped and not detached. Node ties a non-detached
      // child's life to its own on Windows, so a detached one would answer a different question.
      const cmd = start('cmd', command, argv, { ...spawnOptions, detached: false, stdio: ['pipe', 'pipe', 'pipe'] });
      cmd.stdout.resume();
      cmd.stderr.resume();
      cmd.once('exit', (code) => process.exit(code ?? 91));
    } else {
      const cmd = process.env.ComSpec || 'cmd.exe';
      start('short', cmd, ['/d', '/s', '/c', 'exit /b 23']);
      // The npm entry point hands its own streams to the native program, also without detaching it.
      start('leaf', process.execPath, [script, ...args('leaf')], { detached: false, stdio: 'inherit' })
        .once('exit', (code) => process.exit(code ?? 91));
    }
    return;
  }

  if (role === 'wrapper') {
    if (name === 'inspection-harmless') {
      process.stdin.resume();
      mark('stdin.armed');
    }
    if (name !== 'pipe-free') {
      // The parent's stdout is fd 3 in the leaf. Its stderr remains standard.
      start('leaf', process.execPath, [script, ...args('leaf')],
        { stdio: ['ignore', 'ignore', 'inherit', process.stdout] });
    }
    const timer = setInterval(() => {
      if (existsSync(join(dir, 'exit-wrapper'))) { clearInterval(timer); process.exit(0); }
    }, 15);
    return;
  }

  if (name === 'pipe-free') {
    // Start the leaf before any output pipe exists in the worker.
    start('leaf', process.execPath, [script, ...args('leaf')]);
  }
  const wrapper = start('wrapper', process.execPath, [script, ...args('wrapper')],
    { stdio: [name === 'inspection-harmless' ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  wrapper.stdin?.on('error', (error) => { if (error.code !== 'EPIPE') mark('stdin.error', { message: error.message }); });
  for (const stream of ['stdout', 'stderr']) {
    wrapper[stream].once('end', () => mark(`${stream}.end`));
    wrapper[stream].resume();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) run(process.argv.slice(2));
