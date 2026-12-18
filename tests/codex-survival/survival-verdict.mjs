/** OW-098 D57: Attribute worker-death evidence without counting trial cleanup as an exit. */
import { win32 } from 'node:path';
import { millis } from './qualify-trace.mjs';

export const CLOCK_MARGIN_MS = 32;
const CREATION_MARGIN_MS = 250;
export const sameProcess = (left, right) => Boolean(left?.created && right?.created &&
  left.pid === right.pid && left.created === right.created);

export function identityMatches(record, fact) {
  return Boolean(record && fact?.created && record.pid === fact.pid &&
    Number.isSafeInteger(record.processStartedAt) &&
    Math.abs(millis(fact.created) - record.processStartedAt) <= CREATION_MARGIN_MS);
}

export function writerMembership(record, trace, observation) {
  if (!record) return 'unknown';
  if (trace.entries.some((fact) => identityMatches(record, fact))) return true;
  if (trace.complete && identityMatches(record, observation) && observation.status === 'alive' &&
      !trace.members.includes(record.pid)) return false;
  return 'unknown';
}

export function codexIdentity({ trace, worker, mode, native, node, shim }) {
  // Follow the parent chain using creation times as well as PIDs. A reused PID is ambiguous.
  const descendants = new Map([[worker.pid, worker]]);
  for (const fact of trace.entries.filter((entry) => entry.created)
    .sort((a, b) => a.created.localeCompare(b.created))) {
    const parent = descendants.get(fact.parentPid);
    if (parent && fact.created >= parent.created && (!parent.exited || fact.created <= parent.exited) &&
        !descendants.has(fact.pid)) descendants.set(fact.pid, fact);
  }
  const matches = [...descendants.values()].filter((fact) => {
    if (fact.pid === worker.pid || !fact.image) return false;
    if (mode === 'fake') return identityMatches(native, fact) && fact.parentPid === native.parentPid &&
      win32.normalize(fact.image).toLowerCase() === win32.normalize(node).toLowerCase();
    return /^(?:codex|codex-x86_64-pc-windows-msvc|codex-aarch64-pc-windows-msvc)\.exe$/i.test(win32.basename(fact.image));
  });
  // Codex can start its own executable again as a helper. The CLI is the one with no Codex above it.
  const nested = (fact) => {
    for (let up = descendants.get(fact.parentPid); up; up = descendants.get(up.parentPid)) {
      if (matches.includes(up)) return true;
      if (up.pid === worker.pid) return false;
    }
    return false;
  };
  const outermost = matches.filter((fact) => !nested(fact));
  if (outermost.length !== 1) return null;
  const direct = trace.entries.filter((fact) => fact.parentPid === worker.pid && fact.created &&
    win32.basename(fact.image).toLowerCase() === win32.basename(shim).toLowerCase());
  return direct.length === 1 ? { native: outermost[0], wrapper: direct[0] } : null;
}

export function parseWrites(text, identity) {
  if (!identity || typeof text !== 'string') return null;
  const complete = text.split('\n').slice(0, -1);
  const writes = [];
  for (const [index, line] of complete.entries()) {
    const [marker, sequence, timestamp, ...extra] = line.split(' ');
    const at = Number(timestamp);
    if (marker !== identity.marker || sequence !== String(index + 1) || extra.length ||
        !/^\d+$/.test(timestamp ?? '') || !Number.isSafeInteger(at) || at < identity.startedAt ||
        at >= identity.expiry || at < (writes.at(-1)?.at ?? identity.startedAt)) return null;
    writes.push({ sequence: index + 1, at, pid: identity.pid });
  }
  return writes;
}

export function pipeHolders(before, after, wrapper) {
  if (!before || !after || !wrapper) return { stdout: null, stderr: null };
  const results = {};
  for (const endpoint of ['stdout', 'stderr']) {
    const anchors = before.groups.filter((group) => group.some((holder) => holder.pid === wrapper.pid && holder[endpoint]));
    if (anchors.length !== 1 || !before.members.some((fact) => sameProcess(fact, wrapper))) {
      results[endpoint] = null;
      continue;
    }
    // The snapshots expose within-sample object equality. A surviving standard handle can
    // carry an attribution forward, but the wire cannot match arbitrary handles across samples.
    const peers = anchors[0].filter((holder) => holder.stdout || holder.stderr);
    const groups = after.groups.filter((group) => group.some((holder) => peers.some((peer) =>
      holder.pid === peer.pid && ((holder.stdout && peer.stdout) || (holder.stderr && peer.stderr)) &&
      sameProcess(before.members.find((fact) => fact.pid === peer.pid),
        after.members.find((fact) => fact.pid === peer.pid)))));
    results[endpoint] = {
      holders: groups.flat(),
      coverageComplete: before.stable && after.stable && after.unknown.length === 0 &&
        after.members.length === 0,
    };
  }
  return results;
}

export function survivalVerdict({
  ready, workerExit, codexObservedAlive, trace, writes, last, writerInJob, expiry,
  observationEnd, clocksStable, afterPipes, writerAtCutoff,
}) {
  const exitAt = workerExit?.exited ? millis(workerExit.exited) : null;
  const afterBound = exitAt ?? workerExit?.observedGoneBy ?? null;
  const beforeBound = exitAt ?? workerExit?.killRequestedAt ?? null;
  const readinessProved = Number.isInteger(ready?.writeCount) && ready.writeCount >= 3;
  const partition = readinessProved && afterBound !== null && beforeBound !== null && clocksStable && writes;
  const lastBefore = partition ? writes.findLast(({ at }) => at < beforeBound - CLOCK_MARGIN_MS) ?? null : null;
  const lastAfter = partition ? writes.findLast(({ at, sequence }) =>
    at > afterBound + CLOCK_MARGIN_MS && at <= observationEnd && at < expiry && sequence > ready.writeCount) ?? null : null;
  const nearExit = partition ? writes.filter(({ at }) =>
    at >= beforeBound - CLOCK_MARGIN_MS && at <= afterBound + CLOCK_MARGIN_MS) : [];
  const links = (trace?.entries ?? []).map(({ pid, image, status, exited, exitCode }) => {
    const at = exited ? millis(exited) : null;
    const endedBeforeCleanup = at !== null && at <= observationEnd;
    let disposition = status;
    if (endedBeforeCleanup) {
      if (pid === workerExit?.pid) disposition = 'worker-only kill';
      else if (at >= expiry - CLOCK_MARGIN_MS) disposition = 'at or after writer expiry boundary';
      else disposition = 'exited before forced cleanup';
    } else if (at !== null) disposition = 'exit outside observation window';
    return { pid, image, at, exitCode, disposition };
  });
  let outcome = 'inconclusive';
  if (readinessProved && afterBound !== null) {
    if (lastAfter) outcome = 'writer-survived';
    else if (codexObservedAlive) outcome = 'codex-survived';
    else if (exitAt !== null && clocksStable && trace?.complete && trace.activeProcesses === 0 && lastBefore &&
        nearExit.length === 0 && last?.sequence === lastBefore.sequence && writerInJob === true &&
        writerAtCutoff?.status === 'exited' && trace.entries.some((fact) => sameProcess(fact, writerAtCutoff)) &&
        trace.entries.some((fact) => sameProcess(fact, workerExit)) && links.every(({ disposition }) =>
          ['worker-only kill', 'exited before forced cleanup'].includes(disposition)) &&
        afterPipes?.stable && afterPipes.members.length === 0 && afterPipes.unknown.length === 0) {
      outcome = 'codex-and-writer-gone';
    }
  }
  return { outcome, exitAt, exitBounds: { earliest: beforeBound, latest: afterBound }, lastBefore, lastAfter, nearExit, links };
}
