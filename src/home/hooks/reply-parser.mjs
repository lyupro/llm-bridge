/** Parses dispatcher replies into guard facts. */
import { cleanReceiptDir, replyReceiptDirs } from '../lib/run-receipts.mjs';
import { RECORDED_STATUS_NAMES } from '../lib/runner/recorded-statuses.mjs';

// OW-098 D6: Receipt syntax and its tolerance belong to src/home/lib/run-receipts.mjs.
export const cleanRunDir = (value) => cleanReceiptDir(value);

export function parseReply(reply) {
  const runDirs = replyReceiptDirs(reply);

  /**
   * Does this reply pronounce a verdict at all? Computed here rather than after meta.json is read,
   * because it decides whether an unnamed folder is worth searching the disk for.
   *
   * Not every honest reply carries one. The runner refuses before creating a folder — a repeat
   * without `--continue`, an impossible `--scope`, a missing `--question` — and its refusal is the
   * whole truthful answer, with no run to name. Escalating those would punish the dispatcher for
   * quoting the runner correctly, and on 2026-08-14 two such refusals arrived in a row.
   */
  // OW-074: a status missing from the hook let replies claiming it escape the mismatch check.
  // The recorded-status owner now supplies the complete list in hook priority order.
  const claimed = RECORDED_STATUS_NAMES.find((status) => new RegExp(`(^|\\n)\\s*\`*${status}\\b`).test(reply));

  return { runDirs, claimed };
}
