/** Finds the run for a repeated launcher call and checks for unfinished OW-098 settlement before answering. */
import { EXIT } from './exit-codes.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFileSync } from '../json-file.mjs';
import { arbiterReportMismatch } from '../meta/arbiter-report-hash.mjs';
import { workerMayBeAlive } from '../meta/run-liveness.mjs';
import { automaticChildMarker, startedRuns } from '../meta/pre-start.mjs';
import { recoverySuccessor } from '../meta/recovery-successor.mjs';
import { readRunAttemptId, RUN_ID_SOURCE } from '../meta/run-attempt-id.mjs';
import { runnerCrashNoteLines } from '../meta/runner-crash-note.mjs';
import { processAlive } from '../process-identity.mjs';
import { exitCodeFor, writeFailure, noRecountLine, chainRuns } from '../write-meta.mjs';
import { readyGrantLines, sameRun } from './continuation.mjs';
import { conflictingOrderOwner, orderOwnerConflictText, runsForOrder } from './order-owner.mjs';
import { withActionRow } from './args.mjs';
import { folderCheckRow, postRunActionVariant } from '../meta/reply.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { orderRuleMessage } from '../order-rules.mjs';
import { normalizeRepoPath } from './project-dir.mjs';
import { savedAdviseReply } from './saved-advise-reply.mjs';
import { answerMarkedAttempt, hasPendingSettlementRepair, isMarkedAttempt } from './attach-marked.mjs';
import { RECORDED_STATUS } from './recorded-statuses.mjs';
import {
  attachLine, savedReplyNotice, liveAttachNotice, pendingNotice, noRunNotice, continuedLine, continuationNotice,
} from '../run-receipts.mjs';

// The attach call is the only process that waits for a worker it did not spawn. Keeping that
// wait here leaves the launcher free to return before a caller's time ceiling kills it.
const POLL_MS = 500;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const WORKER_DEATH_REASON = 'run worker process died without recording a verdict';

function workerDeathExtraLines(runDir) {
  return [
    `Log: llm-bridge read ${runDir}`,
    'Any Codex changes remain in the tree — check them with git status',
    noRecountLine(runDir),
  ];
}

function elapsedSince(startedAt) {
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000));
  if (!Number.isFinite(elapsedSeconds)) return 'unknown';
  const hours = Math.floor(elapsedSeconds / 3600);
  const minutes = Math.floor((elapsedSeconds % 3600) / 60);
  const seconds = elapsedSeconds % 60;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function recordedRunId(runDir) {
  try {
    const attempt = readRunAttemptId({ runDir });
    return attempt.source === RUN_ID_SOURCE.RECORDED ? attempt.runId : null;
  } catch {
    // OW-098 D36 keeps the folder receipt available even when the ID cannot be read.
    return null;
  }
}

export const readJsonFile = (file) => {
  try {
    return readJsonFileSync(file);
  } catch {
    return null;
  }
};

/**
 * Blocks until the worker's reply exists, or until the worker is provably gone without one.
 *
 * Identity is settled once, before the loop: a recycled pid would otherwise keep this call waiting
 * for a reply nobody is going to write, and asking again every 500 ms would spawn the start-time
 * probe for the whole length of a 20-minute run. Inside the loop the question is only whether the
 * number is still busy, which signal 0 answers for free.
 */
export async function waitForReply(runDir, workerPid, status) {
  const replyPath = path.join(runDir, 'reply.txt');
  if (!workerMayBeAlive({ runDir, status })) {
    return fs.existsSync(replyPath) ? fs.readFileSync(replyPath, 'utf8').replace(/\s+$/, '') : null;
  }
  let pollsSinceDeath = 0;
  for (;;) {
    if (fs.existsSync(replyPath)) return fs.readFileSync(replyPath, 'utf8').replace(/\s+$/, '');
    // A dead worker will never write it. Two extra polls before believing that: the pid is
    // released around the same moment as the last write, and the order is not guaranteed.
    if (processAlive(workerPid)) {
      pollsSinceDeath = 0;
    } else {
      pollsSinceDeath += 1;
      if (pollsSinceDeath > 2) return null;
    }
    await sleep(POLL_MS);
  }
}

/**
 * Attach to the run this order already has, returning null when this call must start one.
 *
 * What counts as "not finished yet" is the absence of reply.txt, not the absence of meta.json.
 * The artifact order is meta.json first, reply.txt last, so between the two there is a moment
 * where the verdict exists and the run is not closed — judged by meta.json, a repeat arriving in
 * that window would be refused and sent to the continuation gate instead of being answered. The
 * promise being kept here is that repeating the command is always safe, and a promise with a
 * window in it is not one. markAbandoned() closes dead unmarked runs before the pass gate.
 * OW-098 D22 sends dead marked runs and unfinished external closes through the attempt gate.
 *
 * A repeat that arrives after the verdict is answered from disk rather than refused, for the same
 * reason. A `continue:` grant may attach to a run created from it: the 2026-09-23 dispatcher
 * incident showed that repeating the identical continuation command must return to that run.
 */
export async function attach({
  runsRoot, repo, slug, taskHash, orderId, chain, decisions, grantRun, retryRun, resumeRun, isContinue, noWait, beforeWait,
  closer,
} = {}) {
  const runs = chain || chainRuns(runsRoot, repo, slug, taskHash, orderId);
  const started = startedRuns(runsRoot, runs);
  const runRecords = runs
    .map((run) => ({ run, status: readJsonFile(path.join(runsRoot, run, 'status.json')) }))
    .filter(({ status }) => status);
  const sameOrder = runsForOrder(runRecords, orderId);
  // Plan_80 E18: automatic ancestry is not a consumed manual grant; choose its anchor first.
  const anchors = sameOrder.filter(({ status }) => !automaticChildMarker(status));
  const attachRuns = isContinue
    ? anchors.filter(({ status }) => retryRun
      ? status.retry_of && sameRun(runsRoot, status.retry_of, retryRun)
      : resumeRun
        ? status.resumed_from && sameRun(runsRoot, status.resumed_from, resumeRun)
        : grantRun && status.continued_from && sameRun(runsRoot, status.continued_from, grantRun))
    : anchors;
  if (isContinue && !attachRuns.length) return null;

  const owner = isContinue ? null : conflictingOrderOwner(runRecords, orderId, taskHash);
  if (owner) {
    const ownerDir = path.join(runsRoot, owner.run);
    console.log(withActionRow(orderOwnerConflictText(owner, ownerDir, orderId), 'usage'));
    return EXIT.USAGE;
  }

  // The run an order is currently about is its newest one, and the chain arrives oldest first.
  // Reading it from the end is the whole point: a continuation adds a second run under the same
  // order, and while it was in flight a repeat used to be answered by the first run's reply.txt —
  // a stale verdict presented as this pass's answer. Found by the Plan_11-2 checklist, 2026-08-04.
  let candidate = null;
  for (let i = attachRuns.length - 1; i >= 0; i -= 1) {
    const entry = attachRuns[i];
    const dir = path.join(runsRoot, entry.run);
    if (fs.existsSync(path.join(dir, 'reply.txt'))) {
      candidate = entry;
      break;
    }
    if (workerMayBeAlive({ runDir: dir, status: entry.status }) || isMarkedAttempt(dir)) {
      candidate = entry;
      break;
    }
  }
  if (!candidate) {
    if (!noWait) return null;
    console.log(withActionRow(noRunNotice(orderId), 'pending-no-run'));
    return EXIT.PENDING;
  }

  // OW-083 R1: the task hash excludes the header, so a repeat must also own its ledger. A resume
  // without the label replays the frozen ledger (B6a), so its repeat has nothing to compare.
  if (candidate.status.agent === 'codex-advisor' && !(resumeRun && decisions == null)) {
    const ownerDir = path.join(runsRoot, candidate.run);
    const frozenDecisions = readJsonFile(path.join(ownerDir, 'advisor-task.json'))?.decisions ?? null;
    const runDecisions = frozenDecisions === null ? null : normalizeRepoPath(frozenDecisions);
    const orderDecisions = decisions == null ? null : normalizeRepoPath(decisions);
    if (runDecisions !== orderDecisions) {
      console.log(withActionRow(orderRuleMessage('order-id-owner', {
        violation: 'ledger-changed', orderId, ownerDir, runDecisions, orderDecisions,
      }), 'usage'));
      return EXIT.USAGE;
    }
  }

  let releasedBeforeWait = false;
  const announcedRunIds = new Map();
  return answerRun(candidate, true);

  function announceReceipt(runDir, startedAt) {
    // OW-098 D36 binds the ID to the announced folder, including an automatic continuation.
    if (!announcedRunIds.has(runDir)) announcedRunIds.set(runDir, recordedRunId(runDir));
    console.log(attachLine(runDir, orderId, startedAt, announcedRunIds.get(runDir)));
  }

  // The 2026-08-10_220535_plan25-2-install-table-two-roots incident showed that ATTACH alone
  // can be mistaken for this pass. Distinguish a saved answer from a live run whose verdict is
  // still pending so provenance is truthful while preserving the guarantee that no work restarted.
  function announceSavedReply(runDir, startedAt) {
    announceReceipt(runDir, startedAt);
    console.log(savedReplyNotice(startedAt));
  }

  function announceLiveAttach(runDir, startedAt) {
    announceReceipt(runDir, startedAt);
    console.log(liveAttachNotice(startedAt));
  }

  function announcePending(runDir, startedAt) {
    announceReceipt(runDir, startedAt);
    console.log(withActionRow(pendingNotice(elapsedSince(startedAt)), 'pending'));
  }

  async function startWaiting(entry, runDir) {
    if (!releasedBeforeWait) {
      releasedBeforeWait = true;
      await beforeWait?.();
    }
    announceLiveAttach(runDir, entry.status.started_at);
  }

  async function answerRun(entry, followSuccessor) {
    const runDir = path.join(runsRoot, entry.run);
    const replyPath = path.join(runDir, 'reply.txt');
    const hasReply = fs.existsSync(replyPath);
    if (hasPendingSettlementRepair(runDir)) return answerExternalClose(entry, runDir, followSuccessor);
    if (hasReply) {
      announceSavedReply(runDir, entry.status.started_at);
      const reply = fs.readFileSync(replyPath, 'utf8').replace(/\s+$/, '');
      return afterReply(entry, followSuccessor, true, reply);
    }
    // A successor or marked anchor can already be dead when we attach to it.
    if ((!followSuccessor || isMarkedAttempt(runDir)) && !workerMayBeAlive({ runDir, status: entry.status })) {
      return answerDeath(entry, runDir, followSuccessor);
    }
    // On 2026-08-13 a killed waiting call became an invented FAIL over a run already finished OK.
    // A distinct call outcome lets the dispatcher inspect disk without mistaking pending for failure.
    if (noWait) {
      announcePending(runDir, entry.status.started_at);
      return EXIT.PENDING;
    }
    await startWaiting(entry, runDir);
    const replyText = await waitForReply(runDir, entry.status.pid, entry.status);
    if (hasPendingSettlementRepair(runDir)) {
      return answerExternalClose(entry, runDir, followSuccessor);
    }
    if (replyText !== null) {
      return afterReply(entry, followSuccessor, false, replyText);
    }
    return answerDeath(entry, runDir, followSuccessor);
  }

  function answerExternalClose(entry, runDir, followSuccessor) {
    return answerMarkedAttempt(runDir, {
      agent: entry.status.agent, reason: WORKER_DEATH_REASON,
      action: 'fail-no-result', extraLines: workerDeathExtraLines(runDir), noWait,
      closer,
      announcePending: () => announcePending(runDir, entry.status.started_at),
      startWaiting: () => startWaiting(entry, runDir),
      waitForPoll: () => sleep(POLL_MS),
      answerReply: (reply) => afterReply(entry, followSuccessor, false, reply),
      answerRecordedDeath: () => {
        const meta = readJsonFile(path.join(runDir, 'meta.json'));
        return meta ? answerRecordedDeath(runDir, meta) : null;
      },
    });
  }

  function reportRejected(runDir, meta) {
    const reason = arbiterReportMismatch({ runDir, meta });
    if (reason === null) return false;
    console.log(`FAIL — arbiter report check failed: ${reason}\nRun: ${runDir}`);
    return true;
  }

  function afterReply(entry, followSuccessor, cached, reply) {
    const runDir = path.join(runsRoot, entry.run);
    const meta = readJsonFile(path.join(runDir, 'meta.json'));
    if (cached && reportRejected(runDir, meta)) return EXIT.FAIL;
    console.log(cached ? savedAdviseReply(reply, runDir, entry.status) : reply);
    for (const line of runnerCrashNoteLines(runDir)) console.log(line);
    const code = exitCodeFor(meta?.status);
    if (followSuccessor) {
      // Plan_80 E18: the worker publishes the pointer before reply.txt, possibly during our wait.
      const successor = recoverySuccessor(runsRoot, entry.run);
      if (successor.state === 'invalid') {
        console.log(`Automatic continuation record of ${runDir} is unusable (${successor.reason}); the verdict above is final.`);
      } else if (successor.state === 'valid' && !successor.started) {
        console.log(`Automatic continuation ${successor.childDir} never started Codex; the verdict above is final.`);
      } else if (successor.state === 'valid') {
        console.log(continuedLine(successor.childDir, entry.run));
        console.log(continuationNotice());
        return answerRun({
          run: successor.child, status: readJsonFile(path.join(successor.childDir, 'status.json')),
        }, false);
      }
    }
    // Plan_80 E18: a never-started child must not hide its parent's cached-failure repair.
    if (cached && meta?.status !== RECORDED_STATUS.OK && entry.run === started.at(-1)) {
      console.log(readyGrantLines(runsRoot, started));
    }
    return code;
  }

  function answerDeath(entry, runDir, followSuccessor) {
    // Preserve the verdict if a worker dies after recording it but before saving its reply.
    const meta = readJsonFile(path.join(runDir, 'meta.json'));
    if (meta) return answerRecordedDeath(runDir, meta);
    if (isMarkedAttempt(runDir)) return answerExternalClose(entry, runDir, followSuccessor);
    const { reply } = writeFailure(runDir, entry.status.agent, WORKER_DEATH_REASON, {
      action: 'fail-no-result', extraLines: workerDeathExtraLines(runDir),
    });
    console.log(reply);
    return EXIT.FAIL;
  }

  function answerRecordedDeath(runDir, meta) {
    if (reportRejected(runDir, meta)) return EXIT.FAIL;
    const variant = postRunActionVariant(meta);
    // OW-092 D4: the first published meta.json already contains the folder measurement.
    const folderCheck = folderCheckRow(meta.write_refusal?.measurement?.classification);
    console.log(
      [
        `${meta.status} — ${meta.reason || 'verdict recorded, worker process response not saved'}`,
        ...(variant ? [orderDiagnosticMessage('next-action', { variant })] : []),
        ...(folderCheck !== null ? [folderCheck] : []),
        `Run: ${runDir}`,
      ].join('\n'),
    );
    return exitCodeFor(meta.status);
  }
}
