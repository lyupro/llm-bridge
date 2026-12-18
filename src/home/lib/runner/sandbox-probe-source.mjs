/** Keep the provenance of the sandbox evidence separate from the run that uses it. */
export function sandboxProbeForStatus(probe, source) {
  if (source === 'live') return { ...probe, source };
  if (source !== 'record') throw new TypeError(`Unknown sandbox probe source: ${source}`);
  // A record carries the original observation, with no attempts made by this launch.
  return {
    outcome: probe.outcome,
    witness: probe.witness,
    source,
    observed_at: probe.observedAt,
    observed_run: probe.runFolder,
  };
}
