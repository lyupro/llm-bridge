/**
 * Invoking the `codex` CLI: starting it, stopping its whole tree, and keeping its JSONL stdout
 * in events.jsonl while stderr stays separate. Availability belongs to codex-availability.mjs.
 *
 * Which flags a run gets is the neighbouring codex-args.mjs: this file starts the process and
 * stops it, and knows nothing about what the arguments mean. The two were one module until it
 * outgrew the size limit, and the seam is the honest one — "how we run Codex" against "what we
 * ask it to run".
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHeartbeat, HEARTBEAT_INTERVAL_MS } from '../heartbeat.mjs';
import { MAX_LOG } from './git-state.mjs';
import { createStdoutArrivals } from './stdout-arrivals.mjs';
import { createStopObservation } from './stop-record.mjs';
import { createStopRequestPoller } from './stop-request-poll.mjs';
import { codexEnv } from './codex-env.mjs';
import { assertSuiteCodex, assertSuiteCodexSpawn } from './codex-suite-guard.mjs';
import { sendStdin } from './stdin-send.mjs';

// Thirty seconds, not a fraction of one: after `exit` the pipe still holds whatever Codex wrote
// last, and that tail carries `item.completed` — the result the verdict is read from. A quarter
// of a second is enough to lose it on a loaded Windows host, turning a finished run into "the run
// left no event". The grace exists to bound a grandchild holding stdio open forever (2026-08-06,
// run 2026-08-06_204007_build waited 25 minutes), and thirty seconds bounds that just as well.
const STDIO_DRAIN_GRACE_MS = 30_000;
// Plan_57 D28: a stalled taskkill must not block probe or paid-run deadline settlement forever.
const TASKKILL_TIMEOUT_MS = 10_000;

/**
 * An argument cmd.exe cannot be handed safely, or undefined. `%` is fatal because cmd
 * expands variables even inside quotes. The launcher asks first, so the refusal costs
 * nothing; the worker asks again on its own copy, because a process whose stderr goes
 * nowhere must not be the one to discover this.
 */
export const unsafeForCmd = (args) =>
  ['codex', ...args].find((a) => a.includes('%') || a.includes('"'));

// Plan_57: preflight and paid runs must use the same Windows quoting and npm shim path.
export function codexSpawnSpec(args, platform = process.platform) {
  if (platform !== 'win32') return { command: 'codex', args, options: {} };
  const cmdline = ['codex', ...args].map((a) => (/[\s&|<>^]/.test(a) ? `"${a}"` : a)).join(' ');
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${cmdline}"`],
    options: { windowsVerbatimArguments: true, windowsHide: true },
  };
}

/**
 * Stop the process that owns the Codex invocation. On Windows that process is cmd.exe, so
 * child.kill() would reap only the shell and leave Codex spending quota as its grandchild —
 * the exact orphan left by the killed caller on 2026-07-31. taskkill's tree flag is required;
 * POSIX has no shell wrapper here, so killing the child itself is the honest boundary.
 */
export function stopCodex(child, onWindows = process.platform === 'win32') {
  if (!onWindows) {
    child.kill('SIGKILL');
    return { method: 'signal', status: null, error: null };
  }
  const killed = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: TASKKILL_TIMEOUT_MS,
  });
  if (killed.error || killed.status !== 0) {
    child.kill();
    return { method: 'kill', status: null,
      error: killed.error?.message ?? `taskkill exited with status ${killed.status ?? null}` };
  }
  return { method: 'taskkill', status: killed.status ?? null, error: killed.error?.message ?? null };
}

// Plan_57 D28: keep spawnSync's 1 MiB default (stdout head, stderr tail); overflow is inconclusive, never dead.
const CAPTURE_LIMIT_BYTES = 1024 * 1024;
const CAPTURE_CLOSE_GRACE_MS = 2_000;
const CAPTURE_STOP_GRACE_MS = 5_000;

/**
 * Plan_57 D24: async capture lets the deadline stop the whole Windows process tree,
 * preventing the 2026-07-31 orphan that spawnSync's shell-only timeout leaves behind.
 * Bounded pipe draining also prevents the inherited-stdio hang of 2026-08-06.
 */
export function spawnCaptured(command, args, options) {
  const { timeout, encoding, shell, ...rest } = options ?? {};
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
    throw new TypeError('spawnCaptured requires a finite timeout greater than zero');
  }
  // Covers the availability, sandbox, UTF-8 witness and home-root release probes.
  assertSuiteCodexSpawn(command, args, rest);
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...rest, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let captureError = null;
    let settled = false;
    let stopped = false;
    let deadlineTimer;
    let closeTimer;
    let stopTimer;
    const finish = (status, signal, error, destroyStreams = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      clearTimeout(closeTimer);
      clearTimeout(stopTimer);
      if (destroyStreams) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
      resolve({ status, signal, error, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') });
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      stopCodex(child);
    };
    const onPipeError = (error) => {
      if (settled) return;
      stop();
      finish(null, null, error, true);
    };
    child.stdout.on('error', onPipeError);
    child.stderr.on('error', onPipeError);
    child.stdout.on('data', (chunk) => {
      const incoming = Buffer.from(chunk);
      const room = CAPTURE_LIMIT_BYTES - stdout.length;
      if (incoming.length > room && !captureError) {
        captureError = Object.assign(new Error(`stdout exceeded ${CAPTURE_LIMIT_BYTES} bytes`), { code: 'ENOBUFS' });
      }
      if (room > 0) stdout = Buffer.concat([stdout, incoming.subarray(0, room)]);
    });
    child.stderr.on('data', (chunk) => {
      stderr = Buffer.concat([stderr, Buffer.from(chunk)]);
      if (stderr.length > CAPTURE_LIMIT_BYTES) stderr = stderr.subarray(-CAPTURE_LIMIT_BYTES);
    });
    child.on('error', (error) => finish(null, null, error, true));
    child.on('close', (code, signal) => finish(code, signal, captureError));
    child.on('exit', (code, signal) => {
      if (settled) return;
      clearTimeout(deadlineTimer);
      clearTimeout(stopTimer);
      closeTimer = setTimeout(() => finish(code, signal, captureError, true), CAPTURE_CLOSE_GRACE_MS);
    });
    deadlineTimer = setTimeout(() => {
      captureError = Object.assign(new Error(`timed out after ${timeout} ms`), { code: 'ETIMEDOUT' });
      stop();
      if (!settled) {
        stopTimer = setTimeout(() => finish(null, null, captureError, true), CAPTURE_STOP_GRACE_MS);
      }
    }, timeout);
  });
}

/**
 * Windows npm ships `codex` as codex.cmd, and Node refuses to spawn .cmd without a
 * shell. One command line through cmd.exe keeps a single code path; every argument is
 * quoted here, and unsafeForCmd() has already refused the ones that cannot be.
 *
 * Stdout streams to disk so a killed worker leaves the evidence spawnSync lost (2026-07-31, run 114736).
 * MAX_LOG caps the stream without killing the run. A separate bounded file keeps stderr out of JSONL.
 */
export function runCodex(args, task, eventsPath, budgetMinutes, { graceMs = STDIO_DRAIN_GRACE_MS, cwd, watchdog, stopRequest, onSendOutcome } = {}) {
  const onWindows = process.platform === 'win32';
  const deadlineMs =
    Number.isFinite(budgetMinutes) && budgetMinutes > 0
      ? budgetMinutes * 60 * 1000
      : null;
  let exited = false;
  const heartbeat = createHeartbeat(path.dirname(eventsPath));
  const stampHeartbeat = () => {
    if (!exited) heartbeat.stamp();
  };
  const stderrLog = fs.createWriteStream(path.join(path.dirname(eventsPath), 'stderr.log'), { flags: 'a' });
  const eventsLog = fs.createWriteStream(eventsPath, { flags: 'a' });
  const writeStderrNote = (note) => {
    if (stderrLog.writable && !stderrLog.destroyed && !stderrLog.errored) stderrLog.write(note);
  };
  const arrivals = createStdoutArrivals(path.dirname(eventsPath), writeStderrNote);
  const appendTo = (stream, label) => {
    let written = 0;
    let cut = false;
    return (chunk) => {
      stampHeartbeat();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (written >= MAX_LOG) {
        if (!cut) {
          cut = true;
          stream.write(`\nrun-codex: ${label} truncated at ${MAX_LOG} bytes; further output is not saved\n`);
        }
        return;
      }
      const room = MAX_LOG - written;
      const slice = buf.length > room ? buf.subarray(0, room) : buf;
      written += slice.length;
      stream.write(slice);
    };
  };
  const appendStderr = appendTo(stderrLog, 'stderr log');
  const appendEvents = (() => {
    let pending = Buffer.alloc(0);
    let pendingReceivedAt;
    let written = 0;
    let cut = false;
    const append = (chunk) => {
      const receivedAt = new Date().toISOString();
      stampHeartbeat();
      if (cut) return;
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (incoming.length) pendingReceivedAt = receivedAt;
      pending = pending.length ? Buffer.concat([pending, incoming]) : incoming;
      let newline = pending.indexOf(0x0a);
      while (newline !== -1) {
        const line = pending.subarray(0, newline + 1);
        pending = pending.subarray(newline + 1);
        if (written + line.length > MAX_LOG) {
          cut = true;
          arrivals.recordTruncation(receivedAt, written);
          pending = Buffer.alloc(0);
          return;
        }
        eventsLog.write(line);
        arrivals.recordLine(written, line.length, receivedAt);
        written += line.length;
        newline = pending.indexOf(0x0a);
      }
      if (pending.length > MAX_LOG - written) {
        cut = true;
        arrivals.recordTruncation(receivedAt, written);
        pending = Buffer.alloc(0);
      }
    };
    const finish = () => {
      if (!cut && pending.length && written + pending.length <= MAX_LOG) {
        eventsLog.write(pending);
        arrivals.recordFragment(written, pending.length, pendingReceivedAt);
      }
      pending = Buffer.alloc(0);
    };
    return { append, finish };
  })();

  if (onWindows) {
    // Thrown rather than died: in the worker a bare exit would leave the run open, while a
    // throw goes through the crash handler and closes it with meta.json like any failure.
    const bad = unsafeForCmd(args);
    if (bad) throw new Error(`argument unsafe for cmd.exe (contains % or "): ${bad}`);
  }
  const spec = codexSpawnSpec(args);
  let child;
  try {
    child = spawn(spec.command, spec.args, {
      ...spec.options, cwd, env: assertSuiteCodex(codexEnv(process.env)), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
  } catch (error) {
    for (const log of [eventsLog, stderrLog]) log.on('error', () => {}).destroy();
    void arrivals.close();
    onSendOutcome?.({ status: 'failed', stdinSha256: null, error: error.code ?? error.message });
    throw error;
  }

  return new Promise((resolve) => {
    let failed = false;
    const stop = createStopObservation(onWindows);
    let deadlineTimer;
    let heartbeatTimer;
    let watchdogPoll;
    let stdioGraceTimer;
    let stoppedOnDeadline = false;
    let exitCode;
    let settled = false;
    let elapsedMs = 0;
    const startedAt = Date.now();
    const isChildActive = () => !exited && !settled;
    const poller = stopRequest && createStopRequestPoller({
      ...stopRequest, observation: stop, isChildActive,
      onAccepted({ requestId }) {
        if (!isChildActive()) return;
        writeStderrNote(`\nrun-codex: accepted operator stop request ${requestId}\n`);
        stop.kill(stopCodex(child, onWindows));
      },
    });
    stampHeartbeat();
    heartbeatTimer = setInterval(poller ? () => { stampHeartbeat(); poller.tick(); } : stampHeartbeat, HEARTBEAT_INTERVAL_MS);
    if (watchdog && typeof watchdog.intervalMs === 'number' && watchdog.intervalMs > 0) {
      // Plan_80 E25/E28: ignoring the diagnostic answer means no watchdog can stop Codex.
      watchdogPoll = setInterval(() => {
        if (settled || exited) return;
        watchdog.check();
      }, watchdog.intervalMs);
    }
    child.stdout.on('data', appendEvents.append);
    child.stdout.on('end', appendEvents.finish);
    child.stderr.on('data', (chunk) => {
      appendStderr(chunk);
    });
    // A log file that cannot be opened must not leave Codex spending quota unattended. Without
    // a listener the stream's 'error' event throws inside the worker, and the crash handler
    // closes the run folder while the CLI keeps running — the orphan of 2026-07-31 with an
    // extra step. The run dies, but it dies with its child: killing first, recording second.
    const onStreamError = (which) => (err) => {
      failed = true;
      stop.observe('stream-error', err);
      const note = `\nrun-codex: cannot write ${which}: ${err.message}\n`;
      if (which !== 'stderr.log' && stderrLog.writable) stderrLog.write(note);
      stop.kill(stopCodex(child, onWindows));
    };
    stderrLog.on('error', onStreamError('stderr.log'));
    eventsLog.on('error', onStreamError('events.jsonl'));
    child.on('error', (err) => {
      failed = true;
      stop.observe('spawn-error', err);
      appendStderr(`\nrun-codex: ${err.message}\n`);
    });
    const send = sendStdin(child, Buffer.isBuffer(task) ? task : Buffer.from(task, 'utf8')).then((outcome) => {
      onSendOutcome?.(outcome);
      return outcome;
    });
    send.catch(() => {}); // Observer errors reach the caller after cleanup.
    if (deadlineMs !== null) {
      deadlineTimer = setTimeout(() => {
        clearInterval(watchdogPoll);
        // OW-098 7.4g7f5: the budget still bounds cleanup if the operator kill left Codex
        // running or a grandchild holds stdio. Only an active run without an accepted
        // operator stop records a deadline stop.
        if (!exited && !stop.hasAcceptedOperatorStop()) {
          const elapsed = Date.now() - startedAt;
          stop.observe('deadline');
          stoppedOnDeadline = true;
          elapsedMs = elapsed;
          stderrLog.write(
            `\nrun-codex: run stopped on its deadline after ${elapsed} ms (budget ${deadlineMs} ms)\n`,
          );
        }
        stop.kill(stopCodex(child, onWindows));
      }, deadlineMs);
    }
    // A stream that already failed never calls back from end(), so waiting on both callbacks in
    // sequence hangs the worker until its own deadline — the run then costs a full budget and
    // answers nothing. Closing is best-effort; the verdict is not.
    const close = (stream) =>
      new Promise((done) => {
        if (stream.destroyed || stream.errored) {
          stream.destroy();
          done();
          return;
        }
        stream.end(done);
      });

    // 'exit' fires when Codex is gone; 'close' waits for stdio, which the 2026-08-06 incident
    // showed a grandchild can hold open forever. A bounded drain grace keeps normal logs intact,
    // then closes the run with an explicit marker instead of waiting for an unbounded pipe.
    const finish = async (code, stdioDrained) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      clearInterval(watchdogPoll);
      if (stdioGraceTimer) clearTimeout(stdioGraceTimer);
      if (!stoppedOnDeadline) elapsedMs = Date.now() - startedAt;
      const exit = failed || code === null ? 1 : code;
      appendEvents.finish();
      if (!stdioDrained) {
        try { child.stdout.destroy(); } catch {}
        try { child.stderr.destroy(); } catch {}
      }
      if (poller) {
        poller.stop();
        await poller.drain();
        if (poller.lastError) writeStderrNote(`\nrun-codex: stop request poll failed: ${poller.lastError.message}\n`);
      }
      await arrivals.close();
      await close(stderrLog);
      await close(eventsLog);
      const operatorStop = stop.operatorStopFacts();
      resolve(send.then((outcome) => ({ exit, stoppedOnDeadline, watchdog: watchdog ? watchdog.record() : null,
        elapsedMs, stdioDrained, arrivals: arrivals.summary,
        stop: stop.snapshot(stdioDrained, elapsedMs), send: outcome, ...(operatorStop && { operatorStop }) })));
    };

    child.on('exit', (code, signal) => {
      stop.exit(code, signal);
      exited = true;
      poller?.stop();
      clearInterval(watchdogPoll);
      exitCode = code;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      // The grace is an argument only so tests can prove the fallback without waiting it out;
      // a run never passes one, because a per-run grace is a second place to configure a
      // contract that must be identical for every run.
      stdioGraceTimer = setTimeout(() => finish(exitCode, false), graceMs);
    });
    child.on('close', (code) => finish(code, true));
  });
}
