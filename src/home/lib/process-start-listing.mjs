/** Owns the lazy default listing for one command (OW-149 D2). */
import {
  markStoredProcessStartProbe, PROCESS_START_PROBE_TIMEOUT_MS, sampleProcessStartListing,
} from './process-start-snapshot.mjs';

// The package CLI and installed home can load their own copies in the same process.
const SLOT = Symbol.for('llm-bridge.process-start-listing');
const slot = process[SLOT] ?? (process[SLOT] = { phase: 'unused', read: null });

export const readListedProcessStart = markStoredProcessStartProbe((pid) => {
  if (slot.phase === 'unused') {
    slot.phase = 'spent';
    const started = performance.now();
    const read = sampleProcessStartListing();
    // A result returned after the probe budget cannot become identity evidence.
    if (performance.now() - started < PROCESS_START_PROBE_TIMEOUT_MS) slot.read = read;
  }
  return slot.read?.(pid) ?? null;
});

export function sealProcessStartListing() {
  slot.phase = 'sealed';
}
