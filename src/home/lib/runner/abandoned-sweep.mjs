/** OW-098 D22 and D24 route marked abandonment and interrupted intent replay through the gated closer. */
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../meta/paths.mjs';
import { readSettlementIntent, SETTLEMENT_INTENT_FILE } from '../meta/run-settlement-intent.mjs';
import { parseSettlementBytes, SETTLEMENT_SEAL_FILE } from '../meta/run-settlement.mjs';
import { abandonedReason, markAbandoned } from '../meta/run-state.mjs';
import { closeMarkedAttemptExternally } from './external-close.mjs';
import { decideAttemptMarker } from './run-attempt-close.mjs';
import { recordedRunId } from './run-settlement-seal.mjs';

export function hasPendingIntent(runDir) {
  const intent = readSettlementIntent(runDir);
  if (intent.kind === 'absent') {
    // D22 requires proof of absence because a dangling entry can also return ENOENT.
    if (fs.lstatSync(path.join(runDir, SETTLEMENT_INTENT_FILE), { throwIfNoEntry: false })) {
      throw new Error('intent-unreadable');
    }
    return false;
  }
  if (intent.kind !== 'present') throw new Error(`intent-${intent.kind}`);

  const sealFile = path.join(runDir, SETTLEMENT_SEAL_FILE);
  try {
    if (!fs.lstatSync(sealFile, { throwIfNoEntry: false })) return true;
    const { runId } = parseSettlementBytes(fs.readFileSync(sealFile));
    if (runId !== recordedRunId(runDir)) throw new Error('runId does not match the recorded run ID');
    return false;
  } catch (error) {
    throw new Error(`seal-unreadable: ${error.message}`, { cause: error });
  }
}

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
      if (status?.state !== 'running' && (marker !== 'marked' || !hasPendingIntent(runDir))) continue;
      if (marker === 'integrity') {
        unresolved.push({ run, outcome: 'unresolved', reason: diagnostic });
        continue;
      }

      // D22 trusts the attempt owner under the gate, even when status records a dead pid.
      const result = await closeMarkedAttemptExternally(runDir, {
        agent: status?.agent,
        reason: abandonedReason(runDir, currentTree, status?.repo),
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
