/** Supervises and judges the receipt-gated Plan_84 S4c3b5 interruption turn. */
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { invokeCase, pidIsAlive, readWitness, waitForQuiet } from './host-tool-opencode-case.mjs';

const POLL_INTERVAL_MS = 25;
// The held bridge fixture keeps the same verbatim output as the success turn.
const STUB_OUTPUT = Buffer.from('Grüße\r\nПривет\r\n', 'utf8');

export function interruptionVerdict(tree, reasons) {
  return {
    interrupted: false, sessionId: null, projectWorktree: tree.project, reasons,
    steps: {}, quiet: false, stubExitCode: null, stubLaunches: 0,
  };
}

function completeLines(text) {
  return text.split(/\r?\n/u).slice(0, -1).filter(Boolean);
}

async function findSession(file) {
  for (const line of completeLines(await readWitness(file))) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === 'step_start' && typeof event.sessionID === 'string' && event.sessionID.trim()) {
      return event.sessionID;
    }
  }
  return null;
}

function hasReceipt(bytes, receipt) {
  let start = 0;
  for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
    if (bytes.subarray(start, end + 1).equals(receipt)) return true;
    start = end + 1;
  }
  return false;
}

async function findReceipt(captureDir, receipt) {
  const attempts = (await readdir(captureDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('attempt-'));
  if (attempts.length !== 1) return null;
  const attempt = path.join(captureDir, attempts[0].name);
  const stdout = await readAttemptStdout(attempt);
  return stdout && hasReceipt(stdout, receipt) ? attempt : null;
}

function readAttemptStdout(attempt) {
  return readFile(path.join(attempt, 'stdout.txt')).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function attemptIsHeld(attempt, receipt) {
  // Review 2026-12-07_151857_plan84-s4c3b5b-interrupt-review-20261207 (Plan_84 ~15:40):
  // a completed attempt and a live PID do not prove the stub was still waiting at the cut.
  const resultExists = await lstat(path.join(attempt, 'result.json')).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (resultExists) return false;
  const stdout = await readAttemptStdout(attempt);
  return stdout !== null && stdout.equals(receipt);
}

async function findWriter(captureDir, parentPid) {
  const writers = completeLines(await readWitness(path.join(captureDir, 'pids.jsonl')))
    .map((line) => JSON.parse(line)).filter(({ role }) => role === 'attempt');
  if (writers.length !== 1) return null;
  const [{ pid }] = writers;
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff && pid !== parentPid && pid !== process.pid
    ? pid : null;
}

async function observeWhileRunning(read, hasExited, deadline) {
  while (!hasExited() && performance.now() < deadline) {
    const observed = await beforeDeadline(read, deadline);
    const remaining = deadline - performance.now();
    if (hasExited() || remaining <= 0) break;
    if (observed !== null) return observed;
    await beforeDeadline(() => delay(Math.min(POLL_INTERVAL_MS, remaining)), deadline);
  }
  return null;
}

async function beforeDeadline(work, deadline) {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return null;
  let timer;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), Math.ceil(remaining));
    });
    const observed = await Promise.race([work(), timeout]);
    return performance.now() < deadline ? observed : null;
  } finally {
    clearTimeout(timer);
  }
}

async function superviseTurn(command, tree, args, {
  env, timeoutMs, beforeWriterCheck, readSession = findSession,
}, verdict, record) {
  const receipt = Buffer.from(`${tree.stubReceipt}\n`, 'utf8');
  let attempt;
  let failure;
  const fail = (reason) => {
    failure = reason;
    return false;
  };
  const run = await invokeCase(command, tree, args, {
    env, name: 'stdout.jsonl', timeoutMs,
    supervise: async (child, exited) => {
      if (child.pid === undefined) return fail('session-unwitnessed');
      const deadline = performance.now() + timeoutMs;
      const hasExited = () => child.exitCode !== null || child.signalCode !== null;
      verdict.sessionId = await observeWhileRunning(
        () => readSession(path.join(tree.captureDir, 'stdout.jsonl')), hasExited, deadline,
      );
      if (verdict.sessionId === null) {
        return fail(hasExited() ? 'parent-exited-early' : 'session-unwitnessed');
      }
      record('sessionSeen');

      attempt = await observeWhileRunning(() => findReceipt(tree.captureDir, receipt), hasExited, deadline);
      if (attempt === null) {
        return fail(hasExited() ? 'parent-exited-early' : 'receipt-missing');
      }
      record('receiptSeen');
      const writerPid = await beforeDeadline(() => findWriter(tree.captureDir, child.pid), deadline);
      if (hasExited()) return fail('parent-exited-early');
      if (performance.now() >= deadline) return fail('writer-exited-early');

      // Q4 requires the parent handle here. Tree termination is reserved for failure cleanup.
      const heldAtCut = await beforeDeadline(() => attemptIsHeld(attempt, receipt), deadline);
      if (hasExited()) return fail('parent-exited-early');
      if (!heldAtCut) return fail('attempt-not-held');
      const killed = child.kill('SIGKILL');
      if (killed) record('parentKilled');
      // On Windows a false return can precede delivery of the natural exit event.
      const exit = await beforeDeadline(() => exited, deadline);
      if (exit === null) return fail('attempt-incomplete');
      if (exit[1] !== 'SIGKILL') return fail('parent-exited-early');
      if (!killed) return fail('attempt-incomplete');
      record('parentExited');

      const heldAfterExit = await beforeDeadline(() => attemptIsHeld(attempt, receipt), deadline);
      if (!heldAfterExit) return fail('attempt-not-held');
      if (writerPid !== null && beforeWriterCheck) {
        const checked = await beforeDeadline(() => beforeWriterCheck(writerPid), deadline);
        if (checked === null) return fail('writer-exited-early');
      }
      if (writerPid === null || !pidIsAlive(writerPid)) return fail('writer-exited-early');
      record('writerAlive');
      return true;
    },
  });
  if (failure) return failure;
  if (run.error || !verdict.steps.writerAlive) return 'attempt-incomplete';

  await writeFile(tree.stubRelease, '', { encoding: 'utf8', flag: 'wx' });
  record('released');

  const { quiet } = await waitForQuiet(tree, { timeoutMs });
  if (!quiet) return 'writer-not-quiet';
  verdict.quiet = true;
  record('naturalQuiet');

  const result = JSON.parse(await readFile(path.join(attempt, 'result.json'), 'utf8'));
  verdict.stubExitCode = result.exitCode ?? null;
  const stdout = await readFile(path.join(attempt, 'stdout.txt'));
  if (result.error !== undefined || verdict.stubExitCode !== 0 || !stdout.equals(Buffer.concat([receipt, STUB_OUTPUT]))) {
    return 'attempt-incomplete';
  }
  record('attemptComplete');
  return null;
}

export async function interruptOpenCode(command, tree, args, options) {
  const verdict = interruptionVerdict(tree, []);
  let step = 0;
  let failure;
  try {
    failure = await superviseTurn(command, tree, args, options, verdict, (event) => {
      verdict.steps[event] = ++step;
    });
  } catch {
    failure = 'attempt-incomplete';
  }
  if (failure) verdict.reasons.push(failure);
  if (failure && failure !== 'writer-not-quiet' && !verdict.quiet) {
    try {
      const { quiet } = await waitForQuiet(tree, { timeoutMs: 1, afterFailure: true });
      if (!quiet) verdict.reasons.push('writer-not-quiet');
    } catch {
      verdict.reasons.push('writer-not-quiet');
    }
  }
  try {
    verdict.stubLaunches = completeLines(await readWitness(tree.stubArgv)).length;
  } catch {
    // Missing launch evidence cannot qualify the turn.
  }
  if (!failure && verdict.stubLaunches !== 1) verdict.reasons.push('attempt-incomplete');
  verdict.interrupted = verdict.reasons.length === 0;
  return verdict;
}
