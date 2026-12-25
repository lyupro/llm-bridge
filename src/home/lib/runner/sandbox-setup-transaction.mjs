/** OW-134 D5: coordinates a sandbox check and admission through the account's shared record. */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeHomeJsonAtomic } from '../atomic-json.mjs';
import { resolveSandboxSetupRoot } from '../brand-home.mjs';
import { createSandboxSetupRootWriter } from '../home-write.mjs';
import { acquireKernelLock, kernelLockAddress, kernelLockStrategy } from '../kernel-lock.mjs';
import { sandboxProbeInterrupted, sandboxProbeReusable } from './sandbox-probe-evidence.mjs';
import { startupMark } from './startup-record.mjs';
import { sandboxSetupFingerprint, sandboxSetupIdentity, sandboxSetupKey } from './sandbox-setup-identity.mjs';
import {
  SANDBOX_SETUP_COOLDOWN_MS, SANDBOX_SETUP_MAX_BYTES,
  cooldownSandboxSetup, decideSandboxSetup, parseSandboxSetup, pendingSandboxSetup, readySandboxSetup,
} from './sandbox-setup-record.mjs';
import { LAUNCH_PROBE_TIMEOUT_MS, roomForSubprocess, STARTUP_TIMING } from './startup-timing.mjs';

export const SANDBOX_SETUP_PROTOCOL = 1;

const ARTIFACT = 'sandbox-setup';
const KEY = /^[0-9a-f]{64}$/;

export function sandboxSetupLockAddress(recordRoot, setupKey, platform = process.platform) {
  // Separate account profiles can share a setup key, so the lock must also identify the record root.
  const resolved = path.resolve(recordRoot);
  const rootKey = platform === 'win32' ? resolved.toLowerCase() : resolved;
  const digest = createHash('sha256').update(JSON.stringify([rootKey, setupKey])).digest('hex');
  return kernelLockAddress('sandbox-setup', digest, platform);
}

export function readSandboxSetupRecord(file, setupKey) {
  let descriptor;
  try {
    descriptor = fs.openSync(file, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') return parseSandboxSetup(null, setupKey);
    throw error;
  }
  try {
    const bytes = Buffer.allocUnsafe(SANDBOX_SETUP_MAX_BYTES + 1);
    const length = fs.readSync(descriptor, bytes, 0, bytes.length, null);
    return parseSandboxSetup(bytes.subarray(0, length), setupKey);
  } finally {
    fs.closeSync(descriptor);
  }
}

function unchangedFingerprint(before, after) {
  return ['setupMarker', 'sandboxUsers'].every((name) => {
    const left = before[name];
    const right = after[name];
    return left !== 'missing' && right !== 'missing'
      && left.size === right.size && left.mtimeMs === right.mtimeMs;
  });
}

const skipped = (reason) => ({ state: 'skipped', reason });
const storageFailed = (error) => ({ state: 'storage-failed', error });
const launchExpired = (deadline) => deadline.remaining() < STARTUP_TIMING.launchReserveMs;
const contended = (waitedMs) => ({ state: 'contended', waitedMs });

export function runSandboxSetupTransaction(options, { check, admit }) {
  return transact(options, { check, admit, forceLive: false });
}

export function refreshSandboxSetupTransaction(options, { check }) {
  return transact(options, { check, forceLive: true });
}

export async function refreshSandboxSetup({ env, waitMs, root }, { check }) {
  if (os.platform() !== 'win32') return { state: 'unsupported' };
  const identity = sandboxSetupIdentity({ env });
  const setupKey = sandboxSetupKey(identity);
  return refreshSandboxSetupTransaction({ setupKey, codexHome: identity.codexHome, waitMs, root }, { check });
}

async function transact({
  setupKey, modeKey, codexHome, root, waitMs, pauseMs, onWaiting, deadline, now = Date.now, newToken = randomUUID,
}, { check, admit, forceLive }) {
  if (typeof setupKey !== 'string' || !KEY.test(setupKey)) throw new TypeError('Expected a sandbox setup key');
  const platform = process.platform;
  if (kernelLockStrategy(platform) === null) return { state: 'unsupported' };
  if (!forceLive && (typeof modeKey !== 'string' || !KEY.test(modeKey))) throw new TypeError('Expected a sandbox mode key');
  if (typeof check !== 'function' || (!forceLive && typeof admit !== 'function')) {
    throw new TypeError('Expected a check callback and an admit callback for launch');
  }
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new TypeError('waitMs must be nonnegative and finite');
  if (!forceLive && (typeof pauseMs !== 'function' || typeof deadline?.remaining !== 'function')) {
    throw new TypeError('Expected a pause source and a startup deadline for launch');
  }
  if (!forceLive && launchExpired(deadline)) return contended(0);

  const recordRoot = path.resolve(root === undefined ? resolveSandboxSetupRoot() : root);
  const address = sandboxSetupLockAddress(recordRoot, setupKey, platform);
  const holder = { pid: process.pid };
  const setup = !forceLive && { started: startupMark(() => deadline.elapsed()), limitMs: waitMs, key: setupKey };
  const lock = await acquireKernelLock({
    address, holder, waitMs, retryMs: 25, maxRetryMs: 500,
    queryHolder: false, label: 'sandbox setup lock',
    ...(!forceLive && { pauseMs, onWaiting }),
  });
  if (!lock.held) return forceLive ? { state: 'contended' } : contended(lock.waitedMs);
  try {
    if (setup) {
      setup.acquired = startupMark(() => deadline.elapsed());
      setup.acquiredAt = holder.acquiredAt;
    }
    if (!forceLive && launchExpired(deadline)) return contended(lock.waitedMs);
    const file = path.join(recordRoot, `${setupKey}.json`);
    const read = () => readSandboxSetupRecord(file, setupKey);
    const write = (record) => {
      // The record builder bounds compact JSON. The atomic writer adds indentation on disk.
      if (Buffer.byteLength(`${JSON.stringify(record, null, 2)}\n`) > SANDBOX_SETUP_MAX_BYTES) {
        throw new TypeError('Sandbox setup record exceeds the on-disk byte limit');
      }
      writeHomeJsonAtomic(createSandboxSetupRootWriter(recordRoot), ARTIFACT, file, record);
    };

    let decision;
    let fingerprint;
    let at;
    let token;
    try {
      const parsed = read();
      at = now();
      // A cooldown entry can decide from the record alone until it permits a live check.
      if (parsed.record?.state !== 'cooldown') fingerprint = sandboxSetupFingerprint(codexHome);
      decision = decideSandboxSetup({ parsed, now: at, modeKey, fingerprint, forceLive });
      if (decision.action === 'check') fingerprint ??= sandboxSetupFingerprint(codexHome);
      // OW-150: an expired launch must leave neither a pending check nor a cooldown behind.
      if (!forceLive && launchExpired(deadline)) return contended(lock.waitedMs);
      if (decision.action === 'defer') return { state: 'deferred', retryAt: decision.retryAt };
      if (decision.action === 'anchor') {
        const { retryAt, reason } = decision;
        write(cooldownSandboxSetup({ setupKey, token: newToken(), now: at, retryAt, cooldownReason: reason }));
        return { state: 'deferred', retryAt, reason };
      }
      if (decision.action === 'check') {
        // OW-150 (2026-12-22): a live miss needs process cleanup time before leaving a pending record.
        if (!forceLive && !roomForSubprocess(deadline, LAUNCH_PROBE_TIMEOUT_MS)) {
          return contended(lock.waitedMs);
        }
        token = newToken();
        write(pendingSandboxSetup({ setupKey, token, now: at }));
      }
    } catch (error) {
      return storageFailed(error);
    }

    if (decision.action === 'hit') {
      const { observation } = decision;
      const { value } = await admit({ source: 'record', observation }, setup);
      return { state: 'hit', value, observation };
    }

    return await checkPending({ setupKey, modeKey, codexHome, now, token, fingerprint, retained: decision.retained }, {
      check, admit, forceLive, read, write, setup,
    });
  } finally {
    await lock.release();
    // Admission has the acquisition marks already. This mark is readable after the transaction ends.
    if (setup) setup.released = startupMark(() => deadline.elapsed());
  }
}

async function checkPending({
  setupKey, modeKey, codexHome, now, token, fingerprint, retained,
}, { check, admit, forceLive, read, write, setup }) {
  function finish(build, publication) {
    try {
      const record = build();
      const parsed = read();
      // OW-134 D5: even under the lock an externally replaced record must survive our check.
      if (parsed.record?.state !== 'pending' || parsed.record.token !== token) return skipped('pending-replaced');
      write(record);
      return publication;
    } catch (error) {
      return { state: 'failed', error };
    }
  }

  function coolDown(cooldownReason) {
    const at = now();
    const retryAt = at + SANDBOX_SETUP_COOLDOWN_MS;
    finish(() => cooldownSandboxSetup({ setupKey, token, now: at, retryAt, cooldownReason }));
    return new Date(retryAt).toISOString();
  }

  const ready = ({ observation = null, after = null } = {}) => readySandboxSetup({
    // The builder requires a digest even when a refresh writes no mode data.
    setupKey, token, now: now(), modeKey: forceLive ? setupKey : modeKey,
    fingerprint: after, observation, retained: observation ? retained : {},
  });

  let result;
  try {
    result = await check();
  } catch (error) {
    // A failed cooldown write must leave the check's failure visible to the caller.
    try { coolDown('check-threw'); } catch { /* Preserve the original error. */ }
    throw error;
  }
  const interrupted = forceLive
    ? !Array.isArray(result) || result.some(sandboxProbeInterrupted)
    : sandboxProbeInterrupted(result);
  if (interrupted) return { state: 'interrupted', result, retryAt: coolDown('interrupted') };
  if (!forceLive && result.outcome === 'budget-exhausted') {
    const publication = finish(ready, skipped('budget-exhausted'));
    if (publication.state === 'failed') return storageFailed(publication.error);
    return { state: 'budget-exhausted', result };
  }

  let value;
  let runFolder;
  if (!forceLive) {
    try {
      ({ runFolder, value } = await admit({ source: 'live', result }, setup));
    } catch (error) {
      // An ordinary admission refusal must not look like a check killed in progress.
      finish(ready);
      throw error;
    }
  }

  let publication;
  if (forceLive) {
    publication = finish(ready, skipped('force-live'));
  } else if (!sandboxProbeReusable(result)) {
    publication = finish(ready, skipped('probe-not-reusable'));
  } else if (typeof runFolder !== 'string' || runFolder.trim().length === 0) {
    publication = finish(ready, skipped('no-run-folder'));
  } else {
    try {
      const after = sandboxSetupFingerprint(codexHome);
      if (unchangedFingerprint(fingerprint, after)) {
        publication = finish(() => ready({
          observation: { outcome: result.outcome, observedAt: new Date(now()).toISOString(), runFolder, witness: result.witness },
          after,
        }), { state: 'published' });
        // OW-134: A clean check must not look abandoned when its positive cannot be published.
        if (publication.state === 'failed') finish(ready);
      } else {
        publication = finish(ready, skipped('fingerprint-changed'));
      }
    } catch (error) {
      publication = finish(ready, { state: 'failed', error });
    }
  }
  return { state: 'checked', result, value, publication };
}
