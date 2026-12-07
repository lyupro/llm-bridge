/** Supervises and judges the receipt-gated Plan_84 S4c3b5 interruption turn. */
import { readdir, readFile, writeFile } from 'node:fs/promises';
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
  const stdout = await readFile(path.join(attempt, 'stdout.txt')).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return stdout && hasReceipt(stdout, receipt) ? attempt : null;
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
    const observed = await read();
    const remaining = deadline - performance.now();
    if (hasExited() || remaining <= 0) break;
    if (observed !== null) return observed;
    await delay(Math.min(POLL_INTERVAL_MS, remaining));
  }
  return null;
}

async function exitBeforeDeadline(exited, timeoutMs) {
  let timer;
  try {
    return await Promise.race([exited, new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function superviseTurn(command, tree, args, { env, timeoutMs, beforeWriterCheck }, verdict, record) {
  const receipt = Buffer.from(`${tree.stubReceipt}\n`, 'utf8');
  let attempt;
  let writerPid;
  let failure;
  const run = await invokeCase(command, tree, args, {
    env, name: 'stdout.jsonl',
    supervise: async (child, exited) => {
      if (child.pid === undefined) {
        failure = 'session-unwitnessed';
        return;
      }
      const deadline = performance.now() + timeoutMs;
      const hasExited = () => child.exitCode !== null || child.signalCode !== null;
      verdict.sessionId = await observeWhileRunning(
        () => findSession(path.join(tree.captureDir, 'stdout.jsonl')), hasExited, deadline,
      );
      if (verdict.sessionId === null) {
        failure = hasExited() ? 'parent-exited-early' : 'session-unwitnessed';
        return;
      }
      record('sessionSeen');

      attempt = await observeWhileRunning(() => findReceipt(tree.captureDir, receipt), hasExited, deadline);
      if (attempt === null) {
        failure = hasExited() ? 'parent-exited-early' : 'receipt-missing';
        return;
      }
      record('receiptSeen');
      writerPid = await findWriter(tree.captureDir, child.pid);

      // Q4 requires the parent handle here. Tree termination is reserved for failure cleanup.
      if (hasExited()) {
        failure = 'parent-exited-early';
        return;
      }
      if (!child.kill('SIGKILL')) {
        failure = hasExited() ? 'parent-exited-early' : 'attempt-incomplete';
        return;
      }
      record('parentKilled');
      const exit = await exitBeforeDeadline(exited, timeoutMs);
      if (exit === null) {
        failure = 'attempt-incomplete';
        return;
      }
      if (exit[1] !== 'SIGKILL') {
        failure = 'parent-exited-early';
        return;
      }
      record('parentExited');
    },
  });
  if (failure) return failure;
  if (run.error || !verdict.steps.parentExited) return 'attempt-incomplete';

  if (writerPid !== null) await beforeWriterCheck?.(writerPid);
  if (writerPid === null || !pidIsAlive(writerPid)) return 'writer-exited-early';
  record('writerAlive');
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
      await waitForQuiet(tree, { timeoutMs: 1 });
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
