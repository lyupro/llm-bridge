/** OW-098 D22 and 7.4h route marked attach through gated close and settlement repair before answering. */
import fs from 'node:fs';
import path from 'node:path';
import { EXIT } from './exit-codes.mjs';
import { closeMarkedAttemptExternally } from './external-close.mjs';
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
  closer = closeMarkedAttemptExternally, foundReplyWhileWaiting,
}) {
  const replyPath = path.join(runDir, 'reply.txt');
  const log = `Log: llm-bridge read ${runDir}`;
  const closeOptions = { agent, reason, action, extraLines, deliverReply: (reply) => console.log(reply) };
  let waiting = false;
  for (;;) {
    const { outcome, reason: closeReason, stage } = await closer(runDir, closeOptions);
    switch (outcome) {
      case 'closed':
        return EXIT.FAIL;
      case 'settled':
      case 'receipted':
      case 'already_receipted':
        return fs.existsSync(replyPath) ? answerReplyFromDisk() : (answerRecordedDeath() ?? EXIT.FAIL);
      case 'repair': {
        // Until OW-098 order H dispatches repair, preserve a worker reply observed during the wait.
        if (closeReason === 'verdict-present' && (foundReplyWhileWaiting || waiting) &&
            fs.existsSync(replyPath) && detectSettlementRepair(runDir).kind === 'verdict-only') {
          return answerReplyFromDisk();
        }
        const code = answerRecordedDeath();
        if (code !== null) return code;
        console.log(`${runDir} — close is incomplete and left for repair. ${log}`);
        return EXIT.FAIL;
      }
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
          await startWaiting();
          waiting = true;
        }
        await waitForPoll();
        // OW-098 publishes the reply before the receipt, so poll for repair before answering.
        if (fs.existsSync(replyPath) && !hasPendingSettlementRepair(runDir)) {
          return answerReplyFromDisk();
        }
        break;
      default:
        throw new Error(`Unexpected external close outcome: ${outcome}`);
    }
  }

  function answerReplyFromDisk() {
    return answerReply(fs.readFileSync(replyPath, 'utf8').replace(/\s+$/, ''));
  }

  function unresolved(detail) {
    console.log(`${runDir} — close unresolved (${detail}). Nothing was written by attach. A repeat is safe. ${log}`);
    return EXIT.FAIL;
  }
}
