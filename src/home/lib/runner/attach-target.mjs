/** Decides, read-only, which existing run of an order a repeated call refers to. */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFileSync } from '../json-file.mjs';
import { finishedCapacitySilence } from '../meta/capacity-silence.mjs';
import { automaticChildMarker, startedRuns } from '../meta/pre-start.mjs';
import { recoverySuccessor } from '../meta/recovery-successor.mjs';
import { reportUnavailableRow } from '../meta/report-reply.mjs';
import { workerMayBeAlive } from '../meta/run-liveness.mjs';
import { orderRuleMessage } from '../order-rules.mjs';
import { chainRuns } from '../write-meta.mjs';
import { sameRun } from './continuation.mjs';
import { EXIT } from './exit-codes.mjs';
import { conflictingOrderOwner, orderOwnerConflictText, runsForOrder } from './order-owner.mjs';
import { normalizeRepoPath } from './project-dir.mjs';

export const readJsonFile = (file) => {
  try {
    return readJsonFileSync(file);
  } catch {
    return null;
  }
};

/**
 * What counts as "not finished yet" is the absence of reply.txt, not the absence of meta.json.
 * The artifact order is meta.json first, reply.txt last, so between the two there is a moment
 * where the verdict exists and the run is not closed — judged by meta.json, a repeat arriving in
 * that window would be refused and sent to the continuation gate instead of being answered. The
 * promise being kept here is that repeating the command is always safe, and a promise with a
 * window in it is not one. markAbandoned() closes dead runs with FAIL before the gate, so this
 * path only covers a live run that has not recorded a verdict yet.
 *
 * A repeat that arrives after the verdict is answered from disk rather than refused, for the same
 * reason. A `continue:` grant may attach to a run created from it: the 2026-09-23 dispatcher
 * incident showed that repeating the identical continuation command must return to that run.
 *
 * Plan_85 A2b2b: read-only so the Codex hook can ask the same question before an admission; the
 * launcher's attach() re-reads reply.txt and the successor at answer time, never this observation.
 */
export function inspectAttachTarget({
  runsRoot, repo, agent, slug, taskHash, orderId, chain, decisions, grantRun, retryRun, resumeRun, isContinue, noWait,
}) {
  const runs = chain || chainRuns(runsRoot, repo, agent, slug, taskHash, orderId);
  const started = startedRuns(runsRoot, runs);
  const runRecords = runs
    .map((run) => ({ run, status: readJsonFile(path.join(runsRoot, run, 'status.json')) }))
    .filter(({ status }) => status);
  const sameOrder = runsForOrder(runRecords, orderId);
  // Plan_80 E18: automatic ancestry is not a consumed manual grant; choose its anchor first.
  const anchors = sameOrder.filter(({ status }) => !automaticChildMarker(status));
  // Repeating a grant must return to the run created from it (2026-09-23 dispatcher incident).
  const attachRuns = isContinue
    ? anchors.filter(({ status }) => retryRun
      ? status.retry_of && sameRun(runsRoot, status.retry_of, retryRun)
      : resumeRun
        ? status.resumed_from && sameRun(runsRoot, status.resumed_from, resumeRun)
        : grantRun && status.continued_from && sameRun(runsRoot, status.continued_from, grantRun))
    : anchors;
  if (isContinue && !attachRuns.length) return { kind: 'miss' };

  const owner = isContinue ? null : conflictingOrderOwner(runRecords, orderId, taskHash);
  if (owner) {
    const ownerDir = path.join(runsRoot, owner.run);
    return {
      kind: 'refusal',
      refusal: { text: orderOwnerConflictText(owner, ownerDir, orderId), action: 'usage', exit: EXIT.USAGE },
    };
  }

  // The run an order is currently about is its newest one, and the chain arrives oldest first.
  // Reading it from the end is the whole point: a continuation adds a second run under the same
  // order, and while it was in flight a repeat used to be answered by the first run's reply.txt —
  // a stale verdict presented as this pass's answer. Found by the Plan_11-2 checklist, 2026-08-04.
  let candidate = null;
  let state;
  for (let i = attachRuns.length - 1; i >= 0; i -= 1) {
    const entry = attachRuns[i];
    const dir = path.join(runsRoot, entry.run);
    // meta.json is published before reply.txt, so a recorded verdict can still be in flight.
    if (fs.existsSync(path.join(dir, 'reply.txt'))) {
      candidate = entry;
      state = 'saved';
      break;
    }
    if (workerMayBeAlive({ runDir: dir, status: entry.status })) {
      candidate = entry;
      state = 'live';
      break;
    }
    // OW-074 D2 and OW-142 D2 preserve the recorded answer when the worker dies before saving its reply.
    const meta = readJsonFile(path.join(dir, 'meta.json'));
    if (finishedCapacitySilence(dir, meta) || reportUnavailableRow(meta)) {
      candidate = { ...entry, metadataOnly: true };
      state = 'metadata-only';
      break;
    }
  }
  if (!candidate) return { kind: noWait ? 'no-run' : 'miss' };

  // OW-083 R1: the task hash excludes the header, so a repeat must also own its ledger. A resume
  // without the label replays the frozen ledger (B6a), so its repeat has nothing to compare.
  if (candidate.status.agent === 'codex-advisor' && !(resumeRun && decisions == null)) {
    const ownerDir = path.join(runsRoot, candidate.run);
    const frozenDecisions = readJsonFile(path.join(ownerDir, 'advisor-task.json'))?.decisions ?? null;
    const runDecisions = frozenDecisions === null ? null : normalizeRepoPath(frozenDecisions);
    const orderDecisions = decisions == null ? null : normalizeRepoPath(decisions);
    if (runDecisions !== orderDecisions) {
      const text = orderRuleMessage('order-id-owner', {
        violation: 'ledger-changed', orderId, ownerDir, runDecisions, orderDecisions,
      });
      return { kind: 'refusal', refusal: { text, action: 'usage', exit: EXIT.USAGE } };
    }
  }

  let successorLive = false;
  if (state === 'saved') {
    const successor = recoverySuccessor(runsRoot, candidate.run);
    if (successor.state === 'valid' && successor.started) {
      const status = readJsonFile(path.join(successor.childDir, 'status.json'));
      successorLive = workerMayBeAlive({ runDir: successor.childDir, status });
    }
  }
  return { kind: 'target', entry: candidate, started, state, successorLive };
}
