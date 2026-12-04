/** Determines the capacity-then-silence stop fact from frozen run evidence. */
import path from 'node:path';
import { RECORDED_STATUS } from '../runner/recorded-statuses.mjs';
import { deadlineReason } from './deadline.mjs';
import { isCapacityReconnect, readLines } from './events.mjs';
import { readJson } from './paths.mjs';
import { streamCaptureFacts } from './stream-capture.mjs';

const PRESENT = Object.freeze({
  present: true,
  fact: Object.freeze({ kind: 'capacity-then-silence', version: 1 }),
});

const absent = (reason) => Object.freeze({ present: false, reason });

export function capacitySilenceOf({ deadlineWon, resultOk, status, lastEventLine, capture }) {
  // OW-074 D2: the transport report only describes a stop already attributed to the deadline.
  if (deadlineWon !== true || status?.stopped_on_deadline !== true) return absent('deadline-did-not-win');
  if (resultOk !== false) return absent('result-not-confirmed-unusable');
  if (!capture.captureComplete) return absent(capture.reasons[0]);

  // OW-074 D2: the arrival writer must confirm delivery beyond the shared capture checks.
  const { arrivals = status.stop?.receipts } = status.stop ?? {};
  if (arrivals?.write_error !== null) return absent('arrival-write-unconfirmed');
  if (arrivals.incomplete !== false || arrivals.truncated !== false) return absent('arrival-flags-unconfirmed');

  // OW-074 D2: any later nonblank physical record displaces the candidate.
  if (lastEventLine?.malformed !== false || !isCapacityReconnect(lastEventLine.event)) {
    return absent('tail-is-not-capacity-reconnect');
  }
  return PRESENT;
}

export function capacitySilenceDeadlineVerdict({ runDir, resultOk, launched, lastEventLine, deadlineStopReason }) {
  const verdict = { status: RECORDED_STATUS.FAIL, reason: deadlineStopReason };
  if (resultOk !== false) return verdict;
  const status = launched ?? readJson(path.join(runDir, 'status.json')) ?? {};
  const diagnosis = capacitySilenceOf({
    deadlineWon: true,
    resultOk,
    status,
    lastEventLine: lastEventLine === undefined ? readLines(runDir).lines?.at(-1) : lastEventLine,
    capture: streamCaptureFacts({ runDir, status }),
  });
  if (!diagnosis.present) return verdict;
  return {
    ...verdict,
    reason: `${deadlineStopReason}. Last transport report: model at capacity, then silence.`,
    stopFact: diagnosis.fact,
  };
}

export function finishedCapacitySilence(runDir, meta) {
  if (meta?.status !== RECORDED_STATUS.FAIL) return null;
  if (Object.hasOwn(meta, 'stop_fact')) {
    const { stop_fact: fact, reason } = meta;
    return fact?.kind === PRESENT.fact.kind && fact.version === PRESENT.fact.version ? { fact, reason } : null;
  }
  if (meta.result_ok !== false) return null;
  // OW-074 D2: a deadline marker alone cannot outrank startup or build-history failures.
  const deadlineStopReason = deadlineReason(runDir);
  if (deadlineStopReason === null || meta.reason !== deadlineStopReason) return null;
  const { stopFact, reason } = capacitySilenceDeadlineVerdict({
    runDir, resultOk: meta.result_ok, deadlineStopReason,
  });
  return stopFact ? { fact: stopFact, reason } : null;
}
