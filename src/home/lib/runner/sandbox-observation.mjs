/** Stores successful sandbox probe observations under a kernel lock per effective Codex setup. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeHomeJsonAtomic } from '../atomic-json.mjs';
import { SANDBOX_OBSERVATIONS_DIRNAME } from '../home-registry.mjs';
import { stateDirWriter } from '../home-write.mjs';
import { parseJsonText } from '../json-file.mjs';
import { acquireKernelLock, kernelLockAddress } from '../kernel-lock.mjs';
import { sandboxSetupIdentity, sandboxSetupKey } from './sandbox-setup-identity.mjs';

export {
  SANDBOX_PROBE_POLICY_REVISION, sandboxSetupIdentity, sandboxSetupKey, sandboxModeKey, sandboxSetupFingerprint,
} from './sandbox-setup-identity.mjs';

export const SANDBOX_OBSERVATION_PROTOCOL = 1;

const SCHEMA = 1;
const ARTIFACT = 'sandbox-observation';
const KEY = /^[0-9a-f]{64}$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const isKey = (value) => typeof value === 'string' && KEY.test(value);

export async function withSandboxSetupLock(setupKey, fn, { waitMs }) {
  if (!isKey(setupKey)) throw new TypeError('setupKey must be a sandbox setup digest');
  if (typeof fn !== 'function') throw new TypeError('fn must be a function');
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new TypeError('waitMs must be nonnegative and finite');
  const address = kernelLockAddress('sandbox-setup', setupKey);
  if (address === null) throw new Error('This platform has no sandbox setup kernel lock');
  // The key excludes project, bridge home and mode, so all participants contend on the same setup.
  const lock = await acquireKernelLock({
    address, holder: { pid: process.pid }, waitMs, retryMs: 25, queryHolder: false,
    label: 'sandbox setup lock',
  });
  if (!lock.held) return { state: 'contended' };
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}

function observationFile(stateDir, setupKey) {
  if (!isKey(setupKey)) throw new TypeError('setupKey must be a sandbox setup digest');
  return path.join(stateDir, SANDBOX_OBSERVATIONS_DIRNAME, `${setupKey}.json`);
}

function readRecord(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    // Observation records are written without a BOM and previously treated one as corrupt.
    if (raw.startsWith('\uFEFF')) return null;
    return parseJsonText(file, raw);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.cause instanceof SyntaxError) return null;
    throw error;
  }
}

const validStamp = (stamp) => isObject(stamp) && Object.keys(stamp).length === 2
  && Number.isSafeInteger(stamp.size) && stamp.size >= 0 && Number.isFinite(stamp.mtimeMs);

const completeFingerprint = (fingerprint) => isObject(fingerprint)
  && Object.keys(fingerprint).length === 2
  && validStamp(fingerprint.setupMarker) && validStamp(fingerprint.sandboxUsers);

const sameStamp = (left, right) => left.size === right.size && left.mtimeMs === right.mtimeMs;
const positive = (observation) => isObject(observation) && observation.outcome === 'alive'
  && nonempty(observation.observedAt) && nonempty(observation.runFolder) && isObject(observation.witness);

function matches(record, setupKey, fingerprint) {
  return record?.schema === SCHEMA && record.setupKey === setupKey
    && completeFingerprint(record.fingerprint) && completeFingerprint(fingerprint)
    && sameStamp(record.fingerprint.setupMarker, fingerprint.setupMarker)
    && sameStamp(record.fingerprint.sandboxUsers, fingerprint.sandboxUsers)
    && isObject(record.modes)
    && Object.entries(record.modes).every(([key, observation]) => isKey(key) && positive(observation));
}

// Callers hold the setup lock across read, live probe and publish, or across a revocation and refresh.
export function readSandboxObservation({ stateDir, setupKey, modeKey, fingerprint }) {
  try {
    if (!isKey(modeKey) || !completeFingerprint(fingerprint)) return null;
    const record = readRecord(observationFile(stateDir, setupKey));
    return matches(record, setupKey, fingerprint) ? record.modes[modeKey] ?? null : null;
  } catch {
    return null;
  }
}

export function publishSandboxObservation({ stateDir, setupKey, modeKey, fingerprint, observation }) {
  if (!isKey(modeKey)) throw new TypeError('modeKey must be a sandbox mode digest');
  if (!positive(observation)) throw new TypeError('A successful observation with its witness is required');
  const file = observationFile(stateDir, setupKey);
  const current = readRecord(file);
  if (Number.isInteger(current?.schema) && current.schema > SCHEMA) {
    return { state: 'refused', reason: 'newer-schema' };
  }
  if (!completeFingerprint(fingerprint)) return { state: 'refused', reason: 'incomplete-fingerprint' };

  // Switching generations must not make any previous mode look like it was observed again.
  const modes = matches(current, setupKey, fingerprint) ? current.modes : {};
  const { outcome, observedAt, runFolder, witness } = observation;
  const writer = stateDirWriter(stateDir);
  writeHomeJsonAtomic(writer, ARTIFACT, file, {
    schema: SCHEMA, setupKey, fingerprint, modes: { ...modes, [modeKey]: { outcome, observedAt, runFolder, witness } },
  });
  return { state: 'published' };
}

export function revokeSandboxObservations({ stateDir, setupKey }) {
  const writer = stateDirWriter(stateDir);
  try {
    writer.unlinkSync(ARTIFACT, observationFile(stateDir, setupKey));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export async function refreshSandboxSetup({ stateDir, env, waitMs }, fn) {
  if (os.platform() !== 'win32') return { state: 'unsupported' };
  if (typeof fn !== 'function') throw new TypeError('fn must be a function');
  const setupKey = sandboxSetupKey(sandboxSetupIdentity({ env }));
  return withSandboxSetupLock(setupKey, async () => {
    // OW-134b2: interruption during a live probe must leave the previous positive revoked.
    try {
      revokeSandboxObservations({ stateDir, setupKey });
    } catch (error) {
      // OW-134b2: A launcher must still wait for the live checks when revocation fails.
      return { state: 'revoke-failed', error, value: await fn() };
    }
    return { state: 'revoked', value: await fn() };
  }, { waitMs });
}
