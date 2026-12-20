/** OW-098 D22 and 7.4h route marked abandonment and interrupted settlements through the gated closer. */
import path from 'node:path';
import { readJson } from '../meta/paths.mjs';
import { abandonedReason, markAbandoned } from '../meta/run-state.mjs';
import { closeMarkedAttemptExternally } from './external-close.mjs';
import { decideAttemptMarker } from './run-attempt-close.mjs';
import { detectSettlementRepair } from './settlement-repair.mjs';

export async function sweepAbandonedRuns(runsRoot, captureSnapshot, {
  repoRoot, gateOptions, identityOptions, now, closer = closeMarkedAttemptExternally,
} = {}) {
  let currentTree = captureSnapshot;
  if (typeof captureSnapshot === 'function') {
    // OW-144 D1 shares one recovery capture across legacy and marked verdicts, including failure.
    let attempted = false;
    let snapshot;
    currentTree = () => {
      if (!attempted) {
        attempted = true;
        try {
          snapshot = captureSnapshot();
        } catch {
          // A run can still close with the existing no-snapshot reason.
        }
      }
      return snapshot;
    };
  }
  const candidates = [];
  const changed = markAbandoned(runsRoot, currentTree, {
    repoRoot,
    skip(runDir) {
      const { marker, diagnostic } = decideAttemptMarker(runDir);
      if (marker === 'absent') return false;
      // D22 keeps uncertain registrations out of the legacy writer too.
      candidates.push({ runDir, marker, diagnostic });
      return true;
    },
  });
  const unresolved = [];
  for (const { runDir, marker, diagnostic } of candidates) {
    const run = path.basename(runDir);
    try {
      const statusFile = path.join(runDir, 'status.json');
      const status = readJson(statusFile);
      const wasRunning = status?.state === 'running';
      if (!wasRunning) {
        if (marker !== 'marked') continue;
        const { kind } = detectSettlementRepair(runDir);
        if (kind === 'receipted' || kind === 'none') continue;
      }
      if (marker === 'integrity') {
        unresolved.push({ run, outcome: 'unresolved', reason: diagnostic });
        continue;
      }

      // D22 trusts the attempt owner under the gate, even when status records a dead pid.
      const result = await closer(runDir, {
        agent: status?.agent,
        reason: () => abandonedReason(runDir, currentTree, status?.repo, repoRoot),
        action: 'fail-no-result',
        extraLines: [],
        gateOptions,
        identityOptions,
        now,
      });
      const { outcome, reason, stage, proof } = result;
      if (outcome === 'closed') {
        changed.push({ run, state: result.intent.statusPatch.state });
      } else if (outcome === 'settled' || outcome === 'receipted' || outcome === 'already_receipted') {
        const state = readJson(statusFile)?.state;
        changed.push(wasRunning ? { run, state } : {
          run, state, settlement: outcome, ...(proof === undefined ? {} : { proof }),
        });
      } else {
        unresolved.push({ run, outcome, reason, ...(stage === undefined ? {} : { stage }) });
      }
    } catch (error) {
      unresolved.push({ run, outcome: 'unresolved', reason: error?.message ?? String(error) });
    }
  }
  return Object.freeze({ changed, unresolved });
}
