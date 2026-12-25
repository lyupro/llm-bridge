/** Answers a repeated launcher call, settling unfinished marked attempts and waiting for their verdict if needed. */
import { EXIT } from './exit-codes.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { arbiterReportMismatch } from '../meta/arbiter-report-hash.mjs';
import { automaticChildMarker, startedRuns } from '../meta/pre-start.mjs';
import { workerMayBeAlive } from '../meta/run-liveness.mjs';
import { recoverySuccessor } from '../meta/recovery-successor.mjs';
import { readRunAttemptId, RUN_ID_SOURCE } from '../meta/run-attempt-id.mjs';
import { runnerCrashNoteLines } from '../meta/runner-crash-note.mjs';
import { processAlive } from '../process-identity.mjs';
import { readTargetedProcessStarts, sealProcessStartListing } from '../process-start-listing.mjs';
import { chainRuns, exitCodeFor, writeFailure, noRecountLine, renderCapacitySilenceReply } from '../write-meta.mjs';
import { readyGrantLines, sameRun } from './continuation.mjs';
import { inspectAttachTarget, readJsonFile } from './attach-target.mjs';
import { runsForOrder, conflictingOrderOwner, orderOwnerConflictText } from './order-owner.mjs';
import { orderRuleMessage } from '../order-rules.mjs';
import { normalizeRepoPath } from './project-dir.mjs';
import { withActionRow } from './args.mjs';
import { folderCheckRow, postRunActionVariant } from '../meta/reply.mjs';
import { reportUnavailableRow, withReportEvidence } from '../meta/report-reply.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { savedAdviseReply } from './saved-advise-reply.mjs';
import { answerMarkedAttempt, hasPendingSettlementRepair, isMarkedAttempt } from './attach-marked.mjs';
import { answerReplyWaitExpiry, createReplyWaitProgress } from './reply-wait-progress.mjs';
import { RECORDED_STATUS } from './recorded-statuses.mjs';
import {
  attachLine, savedReplyNotice, liveAttachNotice, pendingNotice, noRunNotice, continuedLine, continuationNotice,
} from '../run-receipts.mjs';

export { readJsonFile };

// The attach call is the only process that waits for a worker it did not spawn. Keeping that
// wait here leaves the launcher free to return before a caller's time ceiling kills it.
const POLL_MS = 500;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitForNextPoll = () => sleep(POLL_MS);
const WORKER_DEATH_REASON = 'run worker process died without recording a verdict';
const REPLY_WAIT_EXPIRED = Symbol('reply-wait-expired');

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

/**
 * The caller judges the worker and seals the listing before releasing its claim.
 *
 * Identity is settled once, before the loop: a recycled pid would otherwise keep this call waiting
 * for a reply nobody is going to write, and asking again every 500 ms would spawn the start-time
 * probe for the whole length of a 20-minute run. Inside the loop the question is only whether the
 * number is still busy, which signal 0 answers for free.
 */
async function waitForReply(runDir, workerPid, poll, waitForPoll) {
  const replyPath = path.join(runDir, 'reply.txt');
  let pollsSinceDeath = 0;
  for (;;) {
    const { hasReply, expired } = poll();
    if (hasReply) {
      try {
        return fs.readFileSync(replyPath, 'utf8').replace(/\s+$/, '');
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
    // A dead worker will never write it. Two extra polls before believing that: the pid is
    // released around the same moment as the last write, and the order is not guaranteed.
    if (processAlive(workerPid, signalUntilProvenGone)) {
      if (expired) return REPLY_WAIT_EXPIRED;
      pollsSinceDeath = 0;
    } else {
      pollsSinceDeath += 1;
      if (pollsSinceDeath > 2) return null;
    }
    await waitForPoll();
  }
}

function signalUntilProvenGone(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    // OW-149: an ambiguous signal result cannot authorize a worker-death verdict.
    if (error?.code === 'ESRCH') throw error;
  }
}

/**
 * The read-only inspector covers saved and live runs. A dead marked anchor can still be settled.
 */
function inspectRepeatTarget(input) {
  const { runsRoot, repo, agent, slug, taskHash, orderId, chain, decisions, grantRun, retryRun, resumeRun, isContinue } = input;
  const runs = chain || chainRuns(runsRoot, repo, agent, slug, taskHash, orderId);
  const target = inspectAttachTarget({ ...input, chain: runs });
  // OW-098 D22: a dead marked anchor is still attachable even with no reply or meta.
  const records = runs.map((run) => ({ run, status: readJsonFile(path.join(runsRoot, run, 'status.json')) }))
    .filter(({ status }) => status);
  const marked = runsForOrder(records, orderId).findLast(({ run, status }) => {
    if (automaticChildMarker(status) || !isMarkedAttempt(path.join(runsRoot, run))) return false;
    if (!isContinue) return true;
    if (retryRun) return status.retry_of && sameRun(runsRoot, status.retry_of, retryRun);
    if (resumeRun) return status.resumed_from && sameRun(runsRoot, status.resumed_from, resumeRun);
    return grantRun && status.continued_from && sameRun(runsRoot, status.continued_from, grantRun);
  });
  if (!marked || (target.kind === 'target' && runs.indexOf(target.entry.run) >= runs.indexOf(marked.run))) return target;
  const owner = isContinue ? null : conflictingOrderOwner(records, orderId, taskHash);
  if (owner) {
    const text = orderOwnerConflictText(owner, path.join(runsRoot, owner.run), orderId);
    return { kind: 'refusal', refusal: { text, action: 'usage', exit: EXIT.USAGE } };
  }
  // A newer ordinary anchor can refuse a changed ledger before the inspector returns its entry.
  if (target.kind === 'refusal' &&
      inspectAttachTarget({ ...input, chain: runs.slice(runs.indexOf(marked.run) + 1) }).kind === 'refusal') {
    return target;
  }
  if (marked.status.agent === 'codex-advisor' && !(resumeRun && decisions == null)) {
    const ownerDir = path.join(runsRoot, marked.run);
    const frozen = readJsonFile(path.join(ownerDir, 'advisor-task.json'))?.decisions;
    const runDecisions = frozen == null ? null : normalizeRepoPath(frozen);
    const orderDecisions = decisions == null ? null : normalizeRepoPath(decisions);
    if (runDecisions !== orderDecisions) {
      const text = orderRuleMessage('order-id-owner', {
        violation: 'ledger-changed', orderId, ownerDir, runDecisions, orderDecisions,
      });
      return { kind: 'refusal', refusal: { text, action: 'usage', exit: EXIT.USAGE } };
    }
  }
  return { kind: 'target', entry: marked, started: startedRuns(runsRoot, runs) };
}

/** Attach to the run this order already has, returning null when this call must start one. */
export async function attach({
  runsRoot, repo, agent, slug, taskHash, orderId, chain, decisions, grantRun, retryRun, resumeRun, isContinue, noWait, beforeWait,
  closer, now, waitForPoll = waitForNextPoll,
} = {}) {
  const target = inspectRepeatTarget({
    runsRoot, repo, agent, slug, taskHash, orderId, chain, decisions, grantRun, retryRun, resumeRun, isContinue, noWait,
  });
  if (target.kind === 'miss') return null;
  if (target.kind === 'no-run') {
    console.log(withActionRow(noRunNotice(orderId), 'pending-no-run'));
    return EXIT.PENDING;
  }
  if (target.kind === 'refusal') {
    const { text, action, exit } = target.refusal;
    console.log(withActionRow(text, action));
    return exit;
  }

  const { entry, started } = target;
  let releasedBeforeWait = false;
  let sealedIdentityOptions;
  const announcedRunIds = new Map();
  return answerRun(entry, true);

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
      // OW-149 D2 seals even an unused slot before the order claim can be released.
      sealProcessStartListing();
      sealedIdentityOptions = { probe: readTargetedProcessStarts([]) };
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
    if (entry.metadataOnly) {
      announceSavedReply(runDir, entry.status.started_at);
      return answerDeath(entry, runDir, followSuccessor);
    }
    // A successor or marked anchor can already be dead when we attach to it.
    if ((!followSuccessor || target.state !== 'live') && !workerMayBeAlive({
      runDir, status: entry.status, ...sealedIdentityOptions,
    })) {
      return answerDeath(entry, runDir, followSuccessor);
    }
    // On 2026-08-13 a killed waiting call became an invented FAIL over a run already finished OK.
    // A distinct call outcome lets the dispatcher inspect disk without mistaking pending for failure.
    if (noWait) {
      announcePending(runDir, entry.status.started_at);
      return EXIT.PENDING;
    }
    const poll = createReplyWaitProgress(runDir, { marked: isMarkedAttempt(runDir), now });
    await startWaiting(entry, runDir);
    const replyText = await waitForReply(runDir, entry.status.pid, poll, waitForPoll);
    if (replyText === REPLY_WAIT_EXPIRED) return answerReplyWaitExpiry(runDir);
    if (hasPendingSettlementRepair(runDir)) {
      return answerExternalClose(entry, runDir, followSuccessor, poll);
    }
    if (replyText !== null) {
      return afterReply(entry, followSuccessor, false, replyText);
    }
    return answerDeath(entry, runDir, followSuccessor);
  }

  function answerExternalClose(entry, runDir, followSuccessor, poll) {
    return answerMarkedAttempt(runDir, {
      agent: entry.status.agent, reason: WORKER_DEATH_REASON,
      action: 'fail-no-result', extraLines: workerDeathExtraLines(runDir), noWait,
      closer, poll, now,
      getSealedIdentityOptions: () => sealedIdentityOptions,
      announcePending: () => announcePending(runDir, entry.status.started_at),
      startWaiting: () => startWaiting(entry, runDir),
      waitForPoll,
      answerReply: (reply) => afterReply(entry, followSuccessor, false, reply),
      answerRecordedDeath: () => {
        const meta = readJsonFile(path.join(runDir, 'meta.json'));
        return meta ? answerRecordedDeath(runDir, meta, entry.status.agent) : null;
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
    const updatedReply = renderCapacitySilenceReply(runDir, meta?.agent ?? entry.status.agent, meta);
    const deliveredReply = withReportEvidence(
      cached ? savedAdviseReply(reply, runDir, entry.status) : reply, runDir, meta?.agent ?? entry.status.agent, meta,
    );
    console.log(updatedReply ?? deliveredReply);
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
    if (updatedReply === null && cached && meta?.status !== RECORDED_STATUS.OK && entry.run === started.at(-1)) {
      console.log(readyGrantLines(runsRoot, started, agent));
    }
    return code;
  }

  function answerDeath(entry, runDir, followSuccessor) {
    // Preserve the verdict if a worker dies after recording it but before saving its reply.
    const meta = readJsonFile(path.join(runDir, 'meta.json'));
    if (meta) return answerRecordedDeath(runDir, meta, entry.status.agent);
    if (isMarkedAttempt(runDir)) return answerExternalClose(entry, runDir, followSuccessor);
    const { reply } = writeFailure(runDir, entry.status.agent, WORKER_DEATH_REASON, {
      action: 'fail-no-result', extraLines: workerDeathExtraLines(runDir),
    });
    console.log(reply);
    return EXIT.FAIL;
  }

  function answerRecordedDeath(runDir, meta, agent) {
    if (reportRejected(runDir, meta)) return EXIT.FAIL;
    const updatedReply = renderCapacitySilenceReply(runDir, meta.agent ?? agent, meta);
    if (updatedReply !== null) {
      console.log(updatedReply);
      for (const line of runnerCrashNoteLines(runDir)) console.log(line);
      return exitCodeFor(meta.status);
    }
    const variant = postRunActionVariant(meta);
    // OW-092 D4: the first published meta.json already contains the folder measurement.
    const folderCheck = folderCheckRow(meta.write_refusal?.measurement?.classification);
    const reportWarning = reportUnavailableRow(meta);
    console.log(
      [
        `${meta.status} — ${meta.reason || 'verdict recorded, worker process response not saved'}`,
        ...(variant ? [orderDiagnosticMessage('next-action', { variant })] : []),
        ...(folderCheck !== null ? [folderCheck] : []),
        ...(reportWarning !== null ? [reportWarning] : []),
        `Run: ${runDir}`,
      ].join('\n'),
    );
    return exitCodeFor(meta.status);
  }
}
