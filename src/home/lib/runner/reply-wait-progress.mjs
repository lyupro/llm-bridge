/** OW-149 D3 bounds a reply wait even when a recycled PID stays occupied. */
import fs from 'node:fs';
import { heartbeatPath } from '../heartbeat.mjs';
import { SETTLEMENT_CLOSE_FILE } from '../meta/run-settlement-close.mjs';
import { SETTLEMENT_INTENT_FILE } from '../meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../meta/run-settlement.mjs';
import { EXIT } from './exit-codes.mjs';

export const REPLY_WAIT_IDLE_MS = 5 * 60 * 1000;
const replyFile = 'reply.txt';
const settlementFiles = [
  SETTLEMENT_INTENT_FILE, 'meta.json', SETTLEMENT_CLOSE_FILE, replyFile, SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE,
];

function heartbeatTime(file) {
  try {
    // A symlink can point at a different attempt's heartbeat.
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile()) return stat.mtimeMs;
  } catch {
    // An unreadable heartbeat supplies no evidence of progress.
  }
  return -Infinity;
}

function observe(runDir, marked) {
  let names;
  try {
    // One target directory read observes both the reply and settlement publications.
    names = fs.readdirSync(runDir);
  } catch {
    return { hasReply: false, stage: 0 };
  }
  const hasReply = names.includes(replyFile);
  const stage = marked
    ? settlementFiles.findLastIndex((file) => names.includes(file)) + 1
    : Number(names.includes('meta.json'));
  return { hasReply, stage };
}

export function createReplyWaitProgress(runDir, { marked, now = () => performance.now() }) {
  const heartbeat = heartbeatPath(runDir);
  let latestHeartbeat = heartbeatTime(heartbeat);
  let furthestStage = observe(runDir, marked).stage;
  let lastProgress = now();

  return function poll() {
    const { hasReply, stage } = observe(runDir, marked);
    const stamp = heartbeatTime(heartbeat);
    const time = now();
    if (stamp > latestHeartbeat || stage > furthestStage) lastProgress = time;
    latestHeartbeat = Math.max(latestHeartbeat, stamp);
    furthestStage = Math.max(furthestStage, stage);
    return { hasReply, expired: time - lastProgress >= REPLY_WAIT_IDLE_MS };
  };
}

export function answerReplyWaitExpiry(runDir) {
  console.log(`${runDir} — the run showed no sign of life for five minutes. Nothing was written by attach. A repeat is safe. Log: llm-bridge read ${runDir}`);
  return EXIT.FAIL;
}
