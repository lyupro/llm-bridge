/** Judges the three independent offline witnesses required by Plan_84 D2. */
import path from 'node:path';
import { REASON_CODES } from './host-tool-record.mjs';

function verdict(group, outcome, reason) {
  if (!Object.hasOwn(REASON_CODES[group], reason)) {
    throw new Error(`Unregistered host-tool verdict reason for ${group}: ${reason}`);
  }
  return { outcome, reason };
}

export function judgeVerbatim({ expected, toolResult }) {
  if (toolResult == null) return verdict('V', 'inconclusive', 'no-tool-event');
  if (expected == null) return verdict('V', 'inconclusive', 'missing-expected-output');
  // Advice risk r4 requires the original payload, including its exact line endings.
  if (typeof expected !== 'string' || typeof toolResult !== 'string' || expected !== toolResult) {
    return verdict('V', 'failed', 'verbatim-mismatch');
  }
  return verdict('V', 'verified', 'verbatim-match');
}

export function judgeRefusal({ toolResult, refusalMarker, launchAttempts, runFoldersBefore, runFoldersAfter, runsRootUnchanged }) {
  // Plan_84 D2 rejects a recorded side effect even when another witness is missing.
  if (launchAttempts > 0 || runsRootUnchanged === false) return verdict('R', 'failed', 'side-effect-observed');
  const hasFolderLists = Array.isArray(runFoldersBefore) && Array.isArray(runFoldersAfter);
  if (hasFolderLists) {
    const before = new Set(runFoldersBefore);
    const after = new Set(runFoldersAfter);
    if (before.size !== after.size || runFoldersAfter.some((folder) => !before.has(folder))) {
      return verdict('R', 'failed', 'side-effect-observed');
    }
  }
  if (toolResult == null) return verdict('R', 'inconclusive', 'no-tool-event');
  if (!hasFolderLists || launchAttempts !== 0 || runsRootUnchanged !== true ||
      typeof refusalMarker !== 'string' || refusalMarker.length === 0) {
    return verdict('R', 'inconclusive', 'missing-side-effect-evidence');
  }
  if (typeof toolResult !== 'string' || !toolResult.includes(refusalMarker)) {
    return verdict('R', 'failed', 'no-refusal-returned');
  }
  return verdict('R', 'verified', 'refusal-returned');
}

function normalizedRunDir(runDir) {
  if (typeof runDir !== 'string' || runDir.length === 0) return null;
  // Plan_84 D2 compares receipt paths lexically, so the judge needs no filesystem access.
  if (process.platform === 'win32') {
    return path.win32.normalize(runDir).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  }
  return path.posix.normalize(runDir.replaceAll('\\', '/')).replace(/\/+$/, '');
}

export function judgeReattach({ first, interrupted, second, liveAtAttach, launchCount, finalRunId }) {
  const firstDir = normalizedRunDir(first?.runDir);
  const secondDir = normalizedRunDir(second?.runDir);
  const firstId = first?.runId;
  const secondId = second?.runId;
  // Advice risk r4 treats a replacement run and an attach after completion as failures.
  if (second?.kind === 'RUN' || launchCount > 1 ||
      (firstId != null && secondId != null && firstId !== secondId) ||
      (firstDir != null && secondDir != null && firstDir !== secondDir) ||
      (firstId != null && finalRunId != null && firstId !== finalRunId)) {
    return verdict('A', 'failed', 'new-run-started');
  }
  if (liveAtAttach === false) return verdict('A', 'failed', 'attach-after-completion');
  if ((first?.kind != null && first.kind !== 'RUN') ||
      (second?.kind != null && second.kind !== 'ATTACH') || (launchCount != null && launchCount !== 1)) {
    return verdict('A', 'failed', 'invalid-reattach-sequence');
  }
  if (interrupted === false) return verdict('A', 'inconclusive', 'wait-not-interrupted');
  if (first?.kind == null || second?.kind == null || !firstId || !secondId || finalRunId == null ||
      firstDir == null || secondDir == null || interrupted !== true || liveAtAttach !== true || launchCount == null) {
    return verdict('A', 'inconclusive', 'missing-reattach-evidence');
  }
  return verdict('A', 'verified', 'same-run-attached');
}

export function judgeHostIdentity({ requested, preflight, session }) {
  if (preflight == null || preflight === '') return verdict('shared', 'inconclusive', 'missing-preflight-version');
  if (preflight !== requested || (session != null && session !== preflight)) {
    return verdict('shared', 'inconclusive', 'host-version-mismatch');
  }
  return null;
}

export function judgeAttempt({ identity, verbatim, refusal, reattach }) {
  // Plan_84 D2 invalidates all witnesses if the executable version cannot be established.
  const identityVerdict = judgeHostIdentity(identity ?? {});
  if (identityVerdict) return { V: { ...identityVerdict }, R: { ...identityVerdict }, A: { ...identityVerdict } };

  const skipped = () => verdict('shared', 'skipped', 'observation-skipped');
  return {
    V: verbatim === null ? skipped() : judgeVerbatim(verbatim ?? {}),
    R: refusal === null ? skipped() : judgeRefusal(refusal ?? {}),
    A: reattach === null ? skipped() : judgeReattach(reattach ?? {}),
  };
}

export function exitCodeFor({ V, R, A }) {
  const cells = [V, R, A];
  if (cells.some((cell) => cell?.outcome === 'failed')) return 1;
  return cells.every((cell) => cell?.outcome === 'verified') ? 0 : 2;
}
