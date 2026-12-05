/** Answers a repeated launcher call from an existing run, waiting for its verdict if needed. */
import { EXIT } from './exit-codes.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { arbiterReportMismatch } from '../meta/arbiter-report-hash.mjs';
import { workerMayBeAlive } from '../meta/run-liveness.mjs';
import { recoverySuccessor } from '../meta/recovery-successor.mjs';
import { processAlive } from '../process-identity.mjs';
import { exitCodeFor, writeFailure, noRecountLine, renderCapacitySilenceReply } from '../write-meta.mjs';
import { readyGrantLines } from './continuation.mjs';
import { inspectAttachTarget, readJsonFile } from './attach-target.mjs';
import { withActionRow } from './args.mjs';
import { folderCheckRow, postRunActionVariant } from '../meta/reply.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { savedAdviseReply } from './saved-advise-reply.mjs';
import { RECORDED_STATUS } from './recorded-statuses.mjs';
import {
  attachLine, savedReplyNotice, liveAttachNotice, pendingNotice, noRunNotice, continuedLine, continuationNotice,
} from '../run-receipts.mjs';

export { readJsonFile };

// The attach call is the only process that waits for a worker it did not spawn. Keeping that
// wait here leaves the launcher free to return before a caller's time ceiling kills it.
const POLL_MS = 500;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The 2026-08-10_220535_plan25-2-install-table-two-roots incident showed that ATTACH alone
// can be mistaken for this pass. Distinguish a saved answer from a live run whose verdict is
// still pending so provenance is truthful while preserving the guarantee that no work restarted.
function announceSavedReply(runDir, orderId, startedAt) {
  console.log(attachLine(runDir, orderId, startedAt));
  console.log(savedReplyNotice(startedAt));
}

function announceLiveAttach(runDir, orderId, startedAt) {
  console.log(attachLine(runDir, orderId, startedAt));
  console.log(liveAttachNotice(startedAt));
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

function announcePending(runDir, orderId, startedAt) {
  console.log(attachLine(runDir, orderId, startedAt));
  console.log(withActionRow(pendingNotice(elapsedSince(startedAt)), 'pending'));
}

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
 */
export async function attach({
  runsRoot, repo, agent, slug, taskHash, orderId, chain, decisions, grantRun, retryRun, resumeRun, isContinue, noWait, beforeWait,
} = {}) {
  const target = inspectAttachTarget({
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
  return answerRun(entry, true);

  async function answerRun(entry, followSuccessor) {
    const runDir = path.join(runsRoot, entry.run);
    const replyPath = path.join(runDir, 'reply.txt');
    if (fs.existsSync(replyPath)) {
      announceSavedReply(runDir, orderId, entry.status.started_at);
      const reply = fs.readFileSync(replyPath, 'utf8').replace(/\s+$/, '');
      return afterReply(entry, followSuccessor, true, reply);
    }
    if (entry.metadataOnly) {
      announceSavedReply(runDir, orderId, entry.status.started_at);
      return answerDeath(entry, runDir);
    }
    // A successor can already be dead when the anchor's saved answer is read.
    if (!followSuccessor && !workerMayBeAlive({ runDir, status: entry.status })) {
      return answerDeath(entry, runDir);
    }
    // On 2026-08-13 a killed waiting call became an invented FAIL over a run already finished OK.
    // A distinct call outcome lets the dispatcher inspect disk without mistaking pending for failure.
    if (noWait) {
      announcePending(runDir, orderId, entry.status.started_at);
      return EXIT.PENDING;
    }
    if (!releasedBeforeWait) {
      releasedBeforeWait = true;
      await beforeWait?.();
    }
    announceLiveAttach(runDir, orderId, entry.status.started_at);
    const replyText = await waitForReply(runDir, entry.status.pid, entry.status);
    if (replyText !== null) {
      return afterReply(entry, followSuccessor, false, replyText);
    }
    return answerDeath(entry, runDir);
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
    console.log(updatedReply ?? (cached ? savedAdviseReply(reply, runDir, entry.status) : reply));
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

  function answerDeath(entry, runDir) {
    // Preserve the existing outcome if a worker dies after this attach begins. Dead anchors are
    // excluded above; assigning an abandoned verdict is pass 2 of Plan_11 and remains separate.
    const meta = readJsonFile(path.join(runDir, 'meta.json'));
    if (meta) {
      if (reportRejected(runDir, meta)) return EXIT.FAIL;
      const updatedReply = renderCapacitySilenceReply(runDir, meta.agent ?? entry.status.agent, meta);
      if (updatedReply !== null) {
        console.log(updatedReply);
        return exitCodeFor(meta.status);
      }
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
    const { reply } = writeFailure(runDir, entry.status.agent, 'run worker process died without recording a verdict', {
      action: 'fail-no-result', extraLines: [
        `Log: llm-bridge read ${runDir}`,
        'Any Codex changes remain in the tree — check them with git status',
        noRecountLine(runDir),
      ],
    });
    console.log(reply);
    return EXIT.FAIL;
  }
}
