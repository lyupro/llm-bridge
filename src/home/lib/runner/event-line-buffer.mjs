/** Buffers Codex stdout for the bounded event log and observes raw complete lines for Plan_85 D41. */
import { MAX_LOG } from './git-state.mjs';

export function createEventLineBuffer({ eventsLog, arrivals, scrubber, lineObserver }) {
  let pending = Buffer.alloc(0);
  let pendingReceivedAt;
  let written = 0;
  let cut = false;

  const noteCaptureLoss = (reason) => {
    // D41 observer failures must not interrupt or leak diagnostics into the logs.
    try { lineObserver?.noteCaptureLoss(reason); } catch {}
  };

  const truncate = (receivedAt) => {
    cut = true;
    noteCaptureLoss('event-log-budget');
    arrivals.recordTruncation(receivedAt, written);
    pending = Buffer.alloc(0);
  };

  const append = (chunk, receivedAt) => {
    if (cut) return;
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (incoming.length) pendingReceivedAt = receivedAt;
    pending = pending.length ? Buffer.concat([pending, incoming]) : incoming;
    let newline = pending.indexOf(0x0a);
    while (newline !== -1) {
      const line = pending.subarray(0, newline + 1);
      pending = pending.subarray(newline + 1);
      if (written + line.length > MAX_LOG) {
        truncate(receivedAt);
        return;
      }
      try { lineObserver?.observeLine(line); } catch { noteCaptureLoss('observer-error'); }
      eventsLog.write(scrubber.line(line));
      arrivals.recordLine(written, line.length, receivedAt);
      written += line.length;
      newline = pending.indexOf(0x0a);
    }
    if (pending.length > MAX_LOG - written) truncate(receivedAt);
  };

  const finish = () => {
    if (!cut && pending.length && written + pending.length <= MAX_LOG) {
      noteCaptureLoss('unterminated-tail');
      eventsLog.write(scrubber.line(pending));
      arrivals.recordFragment(written, pending.length, pendingReceivedAt);
    }
    pending = Buffer.alloc(0);
  };
  return { append, finish };
}
