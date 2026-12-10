/**
 * Stops unmarked runs through the legacy signal and abandonment path.
 * OW-098 D24 handles a marked run through the named attempt's stop protocol.
 */
import path from 'node:path';
import { stopCodex } from '../src/home/lib/runner/codex-cmd.mjs';
import { decideAttemptMarker } from '../src/home/lib/runner/run-attempt-close.mjs';
import { existingStopResult, stopMarkedAttempt, treeOf } from '../src/home/lib/runner/marked-stop.mjs';
import { runLiveness } from '../src/home/lib/meta/run-liveness.mjs';
import {
  IDENTITY_ALIVE,
  IDENTITY_FOREIGN,
  IDENTITY_UNVERIFIED,
  processAlive,
} from '../src/home/lib/process-identity.mjs';
import { markAbandoned, readJson } from '../src/home/lib/write-meta.mjs';
import { resolveRunFolder } from './run-lookup.mjs';

const EXIT_POLL_MS = 25;
const EXIT_WAIT_MS = 2000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function processHandle(pid) {
  return {
    pid,
    kill(signal) {
      try {
        process.kill(pid, signal);
      } catch (err) {
        if (err.code !== 'ESRCH') throw err;
      }
    },
  };
}

async function waitForExit(pid) {
  const deadline = Date.now() + EXIT_WAIT_MS;
  while (processAlive(pid) && Date.now() < deadline) await sleep(EXIT_POLL_MS);
  return !processAlive(pid);
}

function result(exitCode, output) {
  return { exitCode, output };
}

function isMarked(runDir) {
  return decideAttemptMarker(runDir).marker !== 'absent';
}

export async function stop({
  run,
  cwd = process.cwd(),
  runsRootPath,
  commandRunner,
  markedOptions,
} = {}) {
  const lookup = resolveRunFolder({ command: 'stop', run, cwd, runsRootPath });
  if (lookup.error) return result(1, lookup.error);
  const { runDir } = lookup;

  const { marker } = decideAttemptMarker(runDir);
  if (marker === 'marked') return stopMarkedAttempt(runDir, markedOptions);

  const status = readJson(path.join(runDir, 'status.json'));
  const existing = existingStopResult(runDir, status);
  if (existing) return existing;
  if (marker === 'integrity') {
    return result(1, `Run ${runDir} has an unverifiable attempt marker; use attach or unlock.`);
  }
  if (!Number.isInteger(status.pid) || status.pid <= 0) {
    return result(1, `Run ${runDir} has no valid recorded pid; it was not changed.`);
  }

  const { identity } = runLiveness({ runDir, status, commandRunner });
  if (identity === IDENTITY_UNVERIFIED || identity === IDENTITY_FOREIGN) {
    return result(
      1,
      `Process identity could not be confirmed for run ${runDir} (${identity}); no signal was sent. ` +
        '"llm-bridge unlock" closes the record without killing a process.',
    );
  }

  if (identity === IDENTITY_ALIVE) {
    try {
      stopCodex(processHandle(status.pid));
      if (!(await waitForExit(status.pid))) {
        return result(1, `Run ${runDir} did not stop within ${EXIT_WAIT_MS}ms; it was not closed.`);
      }
    } catch (err) {
      return result(1, `Could not stop run ${runDir}: ${err.message}; it was not closed.`);
    }
  }

  // The snapshot is what turns the verdict from a bare label into a list of what the stopped run
  // left in the worktree. Omitting it would close the folder with "no file list is available" —
  // the operator stopping a run by hand is exactly who needs to know what it managed to write.
  markAbandoned(path.dirname(runDir), treeOf(status.repo), { skip: isMarked });
  const closedMeta = readJson(path.join(runDir, 'meta.json'));
  const closedStatus = readJson(path.join(runDir, 'status.json'));
  if (closedMeta?.status === 'FAIL' && closedStatus?.status === 'FAIL' && closedStatus.state !== 'running') {
    return result(0, `Stopped run ${runDir}; recorded FAIL verdict.`);
  }
  return result(1, `Run ${runDir} stopped but could not be closed with consistent FAIL artifacts.`);
}
