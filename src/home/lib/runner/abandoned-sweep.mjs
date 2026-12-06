/** OW-098 D22 routes registered attempts through the gated closer during abandonment sweeps. */
import path from 'node:path';
import { readJson } from '../meta/paths.mjs';
import { abandonedReason, markAbandoned } from '../meta/run-state.mjs';
import { closeMarkedAttemptExternally } from './external-close.mjs';
import { decideAttemptMarker } from './run-attempt-close.mjs';

export async function sweepAbandonedRuns(runsRoot, currentTree, { gateOptions, identityOptions, now } = {}) {
  const candidates = [];
  const changed = markAbandoned(runsRoot, currentTree, {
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
      const status = readJson(path.join(runDir, 'status.json'));
      if (status?.state !== 'running') continue;
      if (marker === 'integrity') {
        unresolved.push({ run, outcome: 'unresolved', reason: diagnostic });
        continue;
      }

      // D22 trusts the attempt owner under the gate, even when status records a dead pid.
      const result = await closeMarkedAttemptExternally(runDir, {
        agent: status.agent,
        reason: abandonedReason(runDir, currentTree, status.repo),
        action: 'fail-no-result',
        extraLines: [],
        gateOptions,
        identityOptions,
        now,
      });
      if (result.outcome === 'closed') {
        changed.push({ run, state: result.intent.statusPatch.state });
      } else {
        unresolved.push({ run, outcome: result.outcome, reason: result.reason });
      }
    } catch (error) {
      unresolved.push({ run, outcome: 'unresolved', reason: error?.message ?? String(error) });
    }
  }
  return Object.freeze({ changed, unresolved });
}
