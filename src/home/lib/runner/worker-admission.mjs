/**
 * Admits a worker and records its identity under its order claim before any paid work starts.
 * Plan_60 D4/D4c, A4 r4: a launcher killed after spawn frees the claim before recording the
 * detached worker, so a second launcher could abandon its run and start another paid run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFileSync } from '../json-file.mjs';
import { writeStatus } from '../meta/run-state.mjs';
import { acceptAttemptHandoff, ATTEMPT_HANDOFF_REASONS } from './attempt-handoff.mjs';
import { acquireOrderClaim } from './order-claim.mjs';
import { decideAttemptMarker } from './run-attempt-close.mjs';
import { recordedRunId } from './run-settlement-seal.mjs';

// Plan_79 B4e: admission reasons are machine-readable codes, not refusal prose.
const REASONS = Object.freeze({
  claimTimeout: 'claim-timeout', closed: 'closed', markerIntegrity: 'marker-integrity',
  ...ATTEMPT_HANDOFF_REASONS,
});
const handoffReasons = Object.values(ATTEMPT_HANDOFF_REASONS);

export function isHandoffAdmissionRefusal(reason) {
  return reason === REASONS.markerIntegrity || handoffReasons.includes(reason);
}

export async function admitWorker({
  runDir, orderId, timing, platform, createServer, handoffToken,
  accept = acceptAttemptHandoff, decideMarker = decideAttemptMarker,
}) {
  const claim = await acquireOrderClaim({
    projectRunsRoot: path.dirname(runDir),
    orderId,
    role: 'worker',
    ...(timing !== undefined ? { timing } : {}),
    ...(platform !== undefined ? { platform } : {}),
    ...(createServer !== undefined ? { createServer } : {}),
  });
  try {
    if (claim.busy) return { admitted: false, reason: REASONS.claimTimeout, holder: claim.holder };
    let status = null;
    try {
      status = readJsonFileSync(path.join(runDir, 'status.json'));
    } catch {
      // Plan_60 A4 r4: an unreadable run cannot authorize paid work after a launcher dies.
    }
    if (status?.state !== 'running' || fs.existsSync(path.join(runDir, 'meta.json'))) {
      return { admitted: false, reason: REASONS.closed, state: status?.state ?? null };
    }
    // OW-098 D22: a marked worker must take ownership under the attempt gate before paid work.
    const admission = { admitted: true };
    try {
      const { marker } = decideMarker(runDir);
      if (marker === 'marked') {
        const { accepted, reason, state, credential } = await accept({
          runDir, runId: recordedRunId(runDir), token: handoffToken,
        });
        if (accepted !== true) {
          if (handoffReasons.includes(reason)) {
            return { admitted: false, reason, ...(state !== undefined ? { state } : {}) };
          }
          return { admitted: false, reason: REASONS.markerIntegrity };
        }
        admission.credential = credential;
      } else if (marker !== 'absent') {
        return { admitted: false, reason: REASONS.markerIntegrity };
      }
    } catch {
      return { admitted: false, reason: REASONS.markerIntegrity };
    }
    // The launcher cannot know this detached process's clock origin; takeover must record the
    // worker's own identity before it starts producing the run's artifacts.
    writeStatus(runDir, {
      pid: process.pid,
      runner_pid: process.pid,
      process_started_at: performance.timeOrigin,
    });
    return admission;
  } finally {
    await claim.release?.();
  }
}
