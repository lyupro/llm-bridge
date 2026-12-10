/** D38 keeps the launcher's handshake evidence separate from the authorization and verdict records. */
import fs from 'node:fs';
import path from 'node:path';
import { writeRunBytesAtomic } from '../atomic-json.mjs';

export const GIT_READ_PREFLIGHT_EVIDENCE_FILE = 'git-read-preflight.json';
export const GIT_READ_PREFLIGHT_EVIDENCE_VERSION = 1;

const MAX_LENGTH = 300;
const OUTCOMES = new Set(['ok', 'skipped', 'refused']);
const shortString = (value) => typeof value === 'string' ? value.slice(0, MAX_LENGTH) : undefined;

function comparisonValue(value) {
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (typeof value === 'string') return shortString(value);
  try {
    return shortString(JSON.stringify(value));
  } catch {
    // D38 evidence is advisory even if a comparison value has no JSON representation.
    return undefined;
  }
}

export function gitReadPreflightEvidence({ result, delivery, platform, elapsedMs }) {
  const { outcome, cause, command, expected, observed, stderrTail } = result ?? {};
  const evidence = {
    version: GIT_READ_PREFLIGHT_EVIDENCE_VERSION,
    enforcement: delivery ? 'enforce' : 'observe',
    outcome: result instanceof Error ? 'exception' : OUTCOMES.has(outcome) ? outcome : 'unknown',
    platform: shortString(platform),
    elapsed_ms: elapsedMs,
  };
  for (const [field, value] of Object.entries({
    cause: shortString(cause),
    command: shortString(command),
    expected: comparisonValue(expected),
    observed: comparisonValue(observed),
    stderr_tail: shortString(stderrTail),
  })) {
    if (value !== undefined) evidence[field] = value;
  }
  return evidence;
}

export function writeGitReadPreflightEvidence(runDir, evidence) {
  try {
    // D38 attaches evidence only to registered runs, while the atomic writer can create parents.
    fs.statSync(runDir);
    const file = path.join(runDir, GIT_READ_PREFLIGHT_EVIDENCE_FILE);
    writeRunBytesAtomic(file, `${JSON.stringify(evidence, null, 2)}\n`);
    return {};
  } catch (error) {
    const code = shortString(error?.code)?.replace(/\s+/g, ' ').trim() || 'UNKNOWN';
    return { warning: shortString(`Warning: could not write ${GIT_READ_PREFLIGHT_EVIDENCE_FILE} (${code})`) };
  }
}
