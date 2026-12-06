/** OW-098 D22 settles marked attempts under the attempt gate before attach answers. */
import fs from 'node:fs';
import path from 'node:path';
import { SETTLEMENT_INTENT_FILE } from '../meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE } from '../meta/run-settlement.mjs';
import { EXIT } from './exit-codes.mjs';
import { closeMarkedAttemptExternally } from './external-close.mjs';
import { decideAttemptMarker } from './run-attempt-close.mjs';

export function isMarkedAttempt(runDir) {
  return decideAttemptMarker(runDir).marker === 'marked';
}

export function hasPendingExternalClose(runDir) {
  return !fs.existsSync(path.join(runDir, SETTLEMENT_FILE)) && isMarkedAttempt(runDir) &&
    Boolean(fs.lstatSync(path.join(runDir, SETTLEMENT_INTENT_FILE), { throwIfNoEntry: false }));
}

export async function answerMarkedAttempt(runDir, {
  agent, reason, action, extraLines, noWait, announcePending, startWaiting, waitForPoll, answerReply, answerRecordedDeath,
}) {
  const replyPath = path.join(runDir, 'reply.txt');
  const log = `Log: llm-bridge read ${runDir}`;
  const closeOptions = { agent, reason, action, extraLines, deliverReply: (reply) => console.log(reply) };
  let waiting = false;
  for (;;) {
    const result = await closeMarkedAttemptExternally(runDir, closeOptions);
    switch (result.outcome) {
      case 'closed':
        return EXIT.FAIL;
      case 'repair': {
        const code = answerRecordedDeath();
        if (code !== null) return code;
        console.log(`${runDir} — close is incomplete and left for repair. ${log}`);
        return EXIT.FAIL;
      }
      case 'unresolved':
        console.log(`${runDir} — close unresolved (${result.reason}). Nothing was written by attach. A repeat is safe. ${log}`);
        return EXIT.FAIL;
      case 'owner-alive':
      case 'deferred':
        if (noWait) {
          announcePending();
          return EXIT.PENDING;
        }
        if (!waiting) {
          await startWaiting();
          waiting = true;
        }
        await waitForPoll();
        // The reply is published before the receipt. An interrupted close must still be replayed.
        if (fs.existsSync(replyPath) && !hasPendingExternalClose(runDir)) {
          return answerReply(fs.readFileSync(replyPath, 'utf8').replace(/\s+$/, ''));
        }
        break;
      default:
        throw new Error(`Unexpected external close outcome: ${result.outcome}`);
    }
  }
}
