/** Decides from one read of events.jsonl whether a run's event capture is complete. */
import { readLines } from './events.mjs';

// OW-074 D2 uses the same completeness evidence for the capacity-then-silence diagnosis.
export function streamCaptureFacts({ runDir, status } = {}) {
  if (runDir == null || runDir === '') throw new TypeError('runDir is required');
  if (status === null || typeof status !== 'object' || Array.isArray(status)) {
    throw new TypeError('status must be an object');
  }

  // OW-097 D4 requires the verdict's records and all stream checks to use the same read.
  const { exists, events, lines, text } = readLines(runDir);
  // OW-098 D7 renamed receipts to arrivals. Older run folders still use receipts.
  const { arrivals = status.stop?.receipts } = status.stop ?? {};
  const expectedLines = arrivals?.lines;
  const hasCount = Number.isInteger(expectedLines) && expectedLines >= 0;
  const reasons = [];

  if (!exists) reasons.push('events-unreadable');
  if (status.stdio_drained !== true) reasons.push('drain-unconfirmed');
  if (!hasCount) reasons.push('receipts-missing');
  if (arrivals?.truncated === true) reasons.push('stream-cut');
  if (arrivals?.incomplete === true || (exists && !text.endsWith('\n'))) reasons.push('stream-fragment');
  // OW-097 D4 compares the receipt count with physical lines because the parser drops blanks.
  if (exists && hasCount && (text.match(/\n/g)?.length ?? 0) !== expectedLines) {
    reasons.push('line-count-mismatch');
  }
  if (lines?.some((line) => line.malformed)) reasons.push('malformed-line');

  return { events, captureComplete: reasons.length === 0, reasons };
}
