/** OW-098 D59: Start one bounded helper and accept only its complete, cleanly exited reply. */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_FRAME, parseReply, validRequest } from './windows-job-facts.mjs';

const HELPER = fileURLToPath(new URL('./windows-job-helper.ps1', import.meta.url));

export async function callWindowsJob(input, { cwd, deadline, start = spawn }) {
  const request = { ...input, version: 1, challenge: randomBytes(32).toString('hex') };
  if (!validRequest(request)) throw new Error('invalid job helper request');
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now() || deadline - Date.now() > 30_000) {
    throw new Error('job helper requires a future deadline within 30 seconds');
  }
  const root = process.env.SystemRoot;
  if (!/^[a-z]:[\\/]/i.test(root ?? '') || !/^[a-z]:[\\/]/i.test(cwd ?? '')) {
    throw new Error('job helper requires Windows with an absolute SystemRoot and working directory');
  }
  const executable = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', HELPER, '-Deadline', String(deadline)];
  const wallStart = performance.now();
  const child = start(executable, args, { cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

  return new Promise((resolve, reject) => {
    let exited = null;
    let failure = null;
    let diagnostics = '';
    const chunks = [];
    let bytes = 0;
    const stop = () => {
      if (!exited && child.pid) child.kill();
    };
    const refuse = (message) => {
      clearTimeout(timer);
      const error = new Error(`${message}${diagnostics.trim() ? `: ${diagnostics.trim()}` : ''}`);
      error.helper = { pid: child.pid, exited, wallMs: performance.now() - wallStart, diagnostics };
      reject(error);
    };
    const timer = setTimeout(() => {
      stop();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      refuse(failure || 'job helper timed out');
    }, Math.max(0, deadline - Date.now()));
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= MAX_FRAME) chunks.push(chunk);
      else if (!failure) {
        failure = 'job helper record too large';
        stop();
      }
    });
    child.stderr.on('data', (chunk) => {
      diagnostics += chunk.subarray(0, 2048 - diagnostics.length).toString('utf8');
      diagnostics = diagnostics.slice(0, 2048);
    });
    child.stdin.on('error', (error) => { failure ??= error.message; stop(); });
    child.stdout.on('error', (error) => { failure ??= error.message; stop(); });
    child.stderr.on('error', (error) => { failure ??= error.message; stop(); });
    child.on('error', (error) => { failure ??= error.message; });
    child.once('exit', (code, signal) => { exited = { code, signal }; });
    child.once('close', () => {
      if (failure) return refuse(failure);
      if (Date.now() >= deadline) return refuse('job helper timed out');
      if (!exited || exited.code !== 0 || exited.signal !== null) {
        return refuse(exited?.code === 78 ? 'job helper requires FullLanguage' :
          `job helper exited unexpectedly (${exited?.signal ?? exited?.code ?? 'no exit'})`);
      }
      try {
        const reply = parseReply(Buffer.concat(chunks), request, child.pid);
        clearTimeout(timer);
        resolve({ ...reply, wallMs: performance.now() - wallStart });
      } catch (error) { refuse(error.message); }
    });
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}
