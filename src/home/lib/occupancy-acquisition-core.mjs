/** Implements D51 acquisition for the shipped entry, account repair and tests. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pauseFor } from 'node:timers/promises';
import { occupancyChainSnapshot } from './occupancy-chain.mjs';
import { buildOccupancyEvidence, checkOccupancyEvidence } from './occupancy-evidence.mjs';
import { OCCUPANCY_EVIDENCE_FILE } from './occupancy-format.mjs';
import { applyOccupancyMutation } from './occupancy-mutation.mjs';
import { issueOccupancyQualification } from './occupancy-qualification.mjs';
import { tryOccupancyQualifyLock, waitForOccupancyQualifyLock } from './occupancy-qualify-lock.mjs';
import { inspectOccupancyStorageWithChain } from './occupancy-volume.mjs';
import { judgeWindowsStorage } from './occupancy-windows-judge.mjs';
import { probeWindowsStorage, WINDOWS_OCCUPANCY_PROBE_SCRIPT_DIGEST } from './occupancy-windows-probe.mjs';
import { readJsonFile } from './json-file.mjs';

const storageUnverified = (detail) => ({ ok: false, reason: 'storage-unverified', detail });

function fromWarmCheck(check) {
  return check.state === 'miss' ? storageUnverified(check.detail) : check;
}

export function checkOccupancyAdmission(platform, windowsAdmissionOpen) {
  if (typeof platform !== 'string' || platform.length === 0) {
    throw new TypeError('Expected an explicit occupancy platform');
  }
  if (typeof windowsAdmissionOpen !== 'boolean') {
    throw new TypeError('Expected an explicit Windows admission gate');
  }
  if (platform === 'win32' && !windowsAdmissionOpen) {
    return { ok: false, reason: 'storage-unverified', evidence: { admission: 'windows-closed' } };
  }
  return { ok: true };
}

function inspectStorage(root, platform, lstat, probes) {
  return inspectOccupancyStorageWithChain(root, {
    platform,
    probes: {
      lstat: (entry) => lstat(entry, { bigint: true }),
      stat: probes.stat ?? ((entry) => fs.stat(entry, { bigint: true })),
      readFile: probes.readFile ?? fs.readFile,
      getuid: probes.getuid ?? process.getuid,
      probeWindowsStorage: probes.probeWindowsStorage ?? probeWindowsStorage,
      judgeWindowsStorage,
    },
  });
}

export async function qualifyOccupancyCreationSite({
  root, platform, windowsAdmissionOpen,
  lstat = fs.lstat, probes = {}, monotonicNow = () => performance.now(),
}) {
  const admission = checkOccupancyAdmission(platform, windowsAdmissionOpen);
  if (!admission.ok) return admission;

  const paths = platform === 'win32' ? path.win32 : path.posix;
  const startedAt = monotonicNow();
  const { result, chain } = await inspectStorage(root, platform, lstat, probes);
  if (!result.ok) return result;

  const requested = paths.resolve(root);
  const changed = { ok: false, reason: 'storage-identity-changed', detail: 'chain-before-creation' };
  if (chain[0].path === requested) return changed;
  try {
    await lstat(requested, { bigint: true });
    return changed;
  } catch (error) {
    if (error?.code !== 'ENOENT') return changed;
  }

  // D51 lets the ancestor snapshot justify creation. Its chain can never match a real store for publication.
  const qualification = issueOccupancyQualification({
    root: requested, platform, chain, startedAt, files: [OCCUPANCY_EVIDENCE_FILE],
  });
  return { ok: true, qualification };
}

export async function acquireOccupancyStorageCore({
  root, platform, windowsAdmissionOpen, allowRebind = false,
  lstat = fs.lstat, probes = {}, userInfo = os.userInfo, wallNow = Date.now,
  bootTime = () => wallNow() - os.uptime() * 1_000,
  monotonicNow = () => performance.now(), pause = pauseFor,
}) {
  const admission = checkOccupancyAdmission(platform, windowsAdmissionOpen);
  if (!admission.ok) return admission;

  const inspect = () => inspectStorage(root, platform, lstat, probes);
  if (platform !== 'win32') {
    const startedAt = monotonicNow();
    const { result, chain } = await inspect();
    if (!result.ok) return result;
    const qualification = issueOccupancyQualification({ root: result.evidence.path, platform, chain, startedAt });
    return { ok: true, qualification };
  }

  const evidenceContext = (chain) => ({
    root: chain[0].path,
    platform,
    account: userInfo(),
    chain,
    scriptDigest: WINDOWS_OCCUPANCY_PROBE_SCRIPT_DIGEST,
    bootTimeMs: bootTime(),
  });

  async function warmCheck(canRebind = false) {
    const startedAt = monotonicNow();
    let lookingAtLeaf = true;
    let missingLeaf = false;
    const snapshot = await occupancyChainSnapshot(root, {
      platform,
      lstat: async (entry, options) => {
        const isLeaf = lookingAtLeaf;
        lookingAtLeaf = false;
        try {
          return await lstat(entry, options);
        } catch (error) {
          if (isLeaf && error?.code === 'ENOENT') missingLeaf = true;
          throw error;
        }
      },
    });
    if (missingLeaf) return { ok: false, reason: 'needs-account-repair' };
    if (!snapshot.ok) return snapshot;

    const { chain } = snapshot;
    const directory = chain[0].path;
    const record = await readJsonFile(path.win32.join(directory, OCCUPANCY_EVIDENCE_FILE)).catch(() => undefined);
    const checked = checkOccupancyEvidence(record, { ...evidenceContext(chain), nowMs: wallNow() });
    if (checked.state === 'identity-changed') {
      if (canRebind) return { state: 'miss', rebound: true };
      return { ok: false, reason: 'storage-identity-changed' };
    }
    if (checked.state === 'miss') return checked;

    const qualification = issueOccupancyQualification({ root: directory, platform, chain, startedAt });
    return { ok: true, qualification };
  }

  async function renew() {
    const recheck = await warmCheck(allowRebind);
    if (recheck.state !== 'miss') return recheck;

    const startedAt = monotonicNow();
    const { result, chain, facts } = await inspect();
    if (!result.ok) return result;
    const directory = result.evidence.path;
    if (chain[0].path !== directory) return { ok: false, reason: 'storage-identity-changed', detail: 'inspection-leaf' };

    const record = buildOccupancyEvidence({ ...evidenceContext(chain), facts, issuedAtMs: wallNow() });
    const file = OCCUPANCY_EVIDENCE_FILE;
    const qualification = issueOccupancyQualification({ root: directory, platform, chain, startedAt, files: [file] });
    const published = await applyOccupancyMutation(qualification, () => ({ ok: true, publications: [{ file, record }] }), {
      root: directory, platform, now: monotonicNow,
    }).catch(() => storageUnverified('evidence-publication-error'));
    if (!published.ok) return { ...published, ok: false };

    // D51 issues a fresh qualification only after the normal warm path validates the publication.
    const renewed = fromWarmCheck(await warmCheck());
    return renewed.ok && recheck.rebound ? { ...renewed, rebound: true } : renewed;
  }

  const initial = await warmCheck(allowRebind);
  if (initial.state !== 'miss') return initial;

  // D51 order: caller's own writer-live → occupancy-qualify → set.
  // Enter with no tree, set, catalog, attempt, sandbox-setup or order-claim lock; release before any tree transition.
  const lock = await tryOccupancyQualifyLock({ root, platform, wallNow });
  if (!lock.ok) {
    if (lock.reason !== 'occupancy-qualify-lock-busy') return lock;
    const waited = await waitForOccupancyQualifyLock({ root, platform, monotonicNow, pause });
    return waited.ok ? fromWarmCheck(await warmCheck()) : waited;
  }

  let outcome;
  try {
    outcome = await renew();
  } finally {
    await lock.release().catch(() => {
      outcome = { ok: false, reason: 'occupancy-qualify-lock-error', detail: 'release' };
    });
  }
  return outcome;
}
