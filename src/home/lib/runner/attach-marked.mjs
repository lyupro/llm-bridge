/** OW-098 D22 and 7.4h route marked attach through gated close and settlement repair before answering. */
import fs from 'node:fs';
import path from 'node:path';
import { EXIT } from './exit-codes.mjs';
import { closeMarkedAttemptExternally } from './external-close.mjs';
import { markStoredProcessStartProbe } from '../process-identity.mjs';
import { answerReplyWaitExpiry, createReplyWaitProgress } from './reply-wait-progress.mjs';
import { decideAttemptMarker } from './run-attempt-close.mjs';
import { detectSettlementRepair } from './settlement-repair.mjs';

export function isMarkedAttempt(runDir) {
  return decideAttemptMarker(runDir).marker === 'marked';
}

export function hasPendingSettlementRepair(runDir) {
  const { kind } = detectSettlementRepair(runDir);
  return kind !== 'receipted' && kind !== 'none';
}

export async function answerMarkedAttempt(runDir, {
  agent, reason, action, extraLines, noWait, announcePending, startWaiting, waitForPoll, answerReply, answerRecordedDeath,
  closer = closeMarkedAttemptExternally, poll, now, getSealedIdentityOptions,
}) {
  const replyPath = path.join(runDir, 'reply.txt');
  const log = `Log: llm-bridge read ${runDir}`;
  const closeOptions = { agent, reason, action, extraLines, deliverReply: (reply) => console.log(reply) };
  let result = await close();
  let waiting = false;
  for (;;) {
    const { outcome, reason: closeReason, stage } = result;
    switch (outcome) {
      case 'closed':
        return EXIT.FAIL;
      case 'settled':
      case 'receipted':
      case 'already_receipted':
        return fs.existsSync(replyPath) ? answerReplyFromDisk() : (answerRecordedDeath() ?? EXIT.FAIL);
      case 'unresolved':
        return unresolved(closeReason);
      case 'none':
        return fs.existsSync(replyPath) ? answerReplyFromDisk() : unresolved(outcome);
      case 'unsealed':
        return unresolved(outcome);
      case 'refused': {
        if (closeReason === 'close-facts-missing') {
          const code = answerRecordedDeath();
          console.log(`${runDir} — settlement incomplete (close facts missing); the recorded verdict above stands. ${log}`);
          return code ?? EXIT.FAIL;
        }
        const detail = stage === undefined ? closeReason : `${closeReason} at ${stage}`;
        console.log(`${runDir} — repair refused (${detail}). Nothing was written by attach. ${log}`);
        return EXIT.FAIL;
      }
      case 'owner-alive':
      case 'deferred':
        if (outcome === 'deferred' && closeReason === 'writer-unverified') return unresolved(closeReason);
        if (noWait) {
          announcePending();
          return EXIT.PENDING;
        }
        if (!waiting) {
          poll ??= createReplyWaitProgress(runDir, { marked: true, now });
          await startWaiting();
          waiting = true;
        }
        await waitForPoll();
        const { hasReply, expired } = poll();
        // OW-098 publishes the reply before the receipt, so poll for repair before answering.
        if (hasReply && !hasPendingSettlementRepair(runDir)) {
          return answerReplyFromDisk();
        }
        if (expired) return answerReplyWaitExpiry(runDir);
        result = await close();
        break;
      default:
        throw new Error(`Unexpected external close outcome: ${outcome}`);
    }
  }

  async function close() {
    const sealed = getSealedIdentityOptions();
    if (!sealed) return closer(runDir, closeOptions);

    // The gated closer re-reads the owner before acting. Its occupied-PID check can
    // use only the retained listing, which may have no observation after a busy gate.
    let occupied = false;
    const probe = markStoredProcessStartProbe((pid) => {
      occupied = true;
      return sealed.probe(pid);
    });
    const result = await closer(runDir, { ...closeOptions, identityOptions: { probe } });
    if (occupied && (result.reason === 'identity-unverified' || result.reason === 'writer-unverified')) {
      return { outcome: 'deferred' };
    }
    return result;
  }

  function answerReplyFromDisk() {
    return answerReply(fs.readFileSync(replyPath, 'utf8').replace(/\s+$/, ''));
  }

  function unresolved(detail) {
    console.log(`${runDir} — close unresolved (${detail}). Nothing was written by attach. A repeat is safe. ${log}`);
    return EXIT.FAIL;
  }
}
