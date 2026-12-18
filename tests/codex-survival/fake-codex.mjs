/** OW-098 D57: Rehearse the npm shim, native CLI and one tool without spending quota. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { unsafeForCmd } from '../../src/home/lib/runner/codex-spawn-spec.mjs';
import { ORDER_FILE, validateOrder } from './survival-worker.mjs';
import { writerLifetime } from './survival-writer.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const WRITER = fileURLToPath(new URL('./survival-writer.mjs', import.meta.url));
export const FAKE_VERSION = 'OW-098 D57 fake Codex';
export const FAKE_PROCESS_FILE = 'fake-native.json';

export function writeFakeShim(dir) {
  const shim = join(dir, 'fake codex.cmd');
  if (unsafeForCmd([process.execPath, SCRIPT], shim)) throw new Error('Unsafe fake Codex shim path');
  writeFileSync(shim, `@echo off\n"${process.execPath}" "${SCRIPT}" %*\n`, 'utf8');
  return shim;
}

async function main(args) {
  const native = args[0] === '--native';
  const actual = native ? args.slice(1) : args;
  const evidence = dirname(actual[actual.indexOf('-o') + 1]);
  const order = validateOrder(JSON.parse(readFileSync(join(evidence, ORDER_FILE), 'utf8')));
  if (order.codex.executable !== join(evidence, 'fake codex.cmd') || actual[0] !== 'exec' ||
      actual[actual.indexOf('-C') + 1] !== order.repo) throw new Error('Invalid fake Codex invocation');
  writerLifetime(order.expiry, Date.now());
  const options = { cwd: order.repo, stdio: 'inherit', windowsHide: true };
  if (!native) {
    const [code] = await once(spawn(process.execPath, [SCRIPT, '--native', ...actual], options), 'exit');
    return code ?? 1;
  }
  process.stdin.resume();
  await once(process.stdin, 'end');
  writerLifetime(order.expiry, Date.now());
  writeFileSync(join(evidence, FAKE_PROCESS_FILE), JSON.stringify({
    pid: process.pid, parentPid: process.ppid, processStartedAt: Math.round(performance.timeOrigin),
  }), { encoding: 'utf8', flag: 'wx' });
  const [code] = await once(spawn(process.execPath, [WRITER, order.repo, order.marker, String(order.expiry)], options), 'exit');
  return code ?? 1;
}

if (resolve(process.argv[1] ?? '') === SCRIPT) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch { process.exitCode = 1; }
}
