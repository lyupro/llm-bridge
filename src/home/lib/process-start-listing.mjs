/** Owns the single process-start observation slot for one command (OW-149 D2). */
import {
  markStoredProcessStartProbe, prepareProcessStartSample, PROCESS_START_PROBE_TIMEOUT_MS, sampleProcessStartListing,
} from './process-start-snapshot.mjs';

// The package CLI and installed home can load their own copies in the same process.
const SLOT = Symbol.for('llm-bridge.process-start-listing');
const slot = process[SLOT] ?? (process[SLOT] = { phase: 'unused', read: null });
const unknown = () => null;

function fillSlot(sample) {
  slot.phase = 'spent';
  const started = performance.now();
  const read = sample();
  // A result returned after the probe budget cannot become identity evidence.
  if (performance.now() - started < PROCESS_START_PROBE_TIMEOUT_MS) slot.read = read;
}

export function readTargetedProcessStarts(pids) {
  if (slot.phase === 'unused') {
    const sample = prepareProcessStartSample(pids);
    // OW-149 D2 leaves the slot available when prune has nothing to sample.
    if (sample) fillSlot(sample);
  }
  return slot.read ?? unknown;
}

export const readListedProcessStart = markStoredProcessStartProbe((pid) => {
  if (slot.phase === 'unused') fillSlot(sampleProcessStartListing);
  return slot.read?.(pid) ?? null;
});

export function sealProcessStartListing() {
  slot.phase = 'sealed';
}
