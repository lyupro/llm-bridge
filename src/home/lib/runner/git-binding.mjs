/** Publishes, retires and resolves verified Git-read launch bindings under Plan_85 D31–D33. */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from '../agents.mjs';
import { writeHomeJsonAtomic } from '../atomic-json.mjs';
import { stateDirWriter } from '../home-write.mjs';
import { parseJsonText, readJsonFileSync } from '../json-file.mjs';
import { acquireKernelLock, directoryDigest, kernelLockAddress } from '../kernel-lock.mjs';
import { runLiveness } from '../meta/run-liveness.mjs';
import { validateWorkerGeneration, workerGenerationIsAlive } from './git-binding-worker.mjs';
import { launchRetirementMarked } from './git-read-retire-marker.mjs';

export const GIT_READ_PROTOCOL = 1;

const REGISTRY = 'git-read-bindings';
export { REGISTRY as GIT_READ_BINDINGS_ARTIFACT };
const ROLES = new Set(Object.keys(AGENTS).filter((name) => AGENTS[name].writes === false));
const OPERATIONS = new Set(['status', 'diff-head', 'diff-base', 'show', 'log']);
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const ISO_TIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function requireField(valid, field) {
  if (!valid) throw new TypeError(`Invalid git binding field: ${field}`);
}

function parseBindingJson(file, bytes) {
  const text = utf8.decode(bytes);
  // D31 rejects BOM-prefixed input before protocol checks, even though the shared parser strips a BOM.
  requireField(text.charCodeAt(0) !== 0xfeff, 'UTF-8 BOM');
  return parseJsonText(file, text);
}

function requireKeys(value, field, keys) {
  requireField(value !== null && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Reflect.ownKeys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key)), field);
}

function requireList(value, field, isItem) {
  requireField(Array.isArray(value) && Reflect.ownKeys(value).length === value.length + 1, field);
  const items = [];
  for (let index = 0; index < value.length; index += 1) {
    requireField(Object.hasOwn(value, index), field);
    const item = value[index];
    requireField(isItem(item), field);
    items.push(item);
  }
  return items;
}

function nonemptyText(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0');
}

function absolutePath(value) {
  return nonemptyText(value) && path.isAbsolute(value)
    && (process.platform !== 'win32' || path.parse(value).root.length > 1);
}

function listedPath(value) {
  if (!nonemptyText(value) || path.win32.parse(value).root !== '') return false;
  const segments = value.split(/[\\/]/);
  return !segments.includes('..') && segments.some((segment) => segment !== '' && segment !== '.');
}

export function validateListedPaths(paths) {
  return requireList(paths, 'grant.paths.list', listedPath);
}

function isoTime(value) {
  if (typeof value !== 'string') return NaN;
  const date = ISO_TIME.exec(value)?.[1];
  if (!date) return NaN;
  const midnight = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(date)) return NaN;
  return Date.parse(value);
}

function requireProtocolVersion(value) {
  requireField(Number.isSafeInteger(value) && value >= 0, 'protocolVersion');
}

function canonicalPaths(paths) {
  if (paths?.kind === 'listed') {
    requireKeys(paths, 'grant.paths', ['kind', 'list']);
    return { kind: 'listed', list: validateListedPaths(paths.list) };
  }
  requireKeys(paths, 'grant.paths', ['kind']);
  requireField(paths.kind === 'whole', 'grant.paths.kind');
  return { kind: 'whole' };
}

function canonicalTarget(target) {
  if (target?.kind === 'base' || target?.kind === 'commit') {
    requireKeys(target, 'grant.target', ['kind', 'commit']);
    requireField(typeof target.commit === 'string' && COMMIT.test(target.commit), 'grant.target.commit');
    return { kind: target.kind, commit: target.commit };
  }
  requireKeys(target, 'grant.target', ['kind']);
  requireField(target.kind === 'uncommitted' || target.kind === 'none', 'grant.target.kind');
  return { kind: target.kind };
}

function canonicalHistory(history) {
  if (history === null) return null;
  requireKeys(history, 'grant.history', ['maxCount']);
  requireField(Number.isSafeInteger(history.maxCount) && history.maxCount > 0, 'grant.history.maxCount');
  return { maxCount: history.maxCount };
}

function canonicalGrant(grant) {
  requireKeys(grant, 'grant', ['paths', 'operations', 'target', 'history']);
  const operations = requireList(grant.operations, 'grant.operations', (operation) => OPERATIONS.has(operation));
  requireField(new Set(operations).size === operations.length, 'grant.operations');
  return {
    paths: canonicalPaths(grant.paths),
    operations,
    target: canonicalTarget(grant.target),
    history: canonicalHistory(grant.history),
  };
}

function canonicalRecord(fields) {
  requireKeys(fields, 'record', [
    'protocolVersion', 'launchId', 'homeId', 'superproject', 'role', 'phase', 'grant', 'expiresAt',
  ]);
  const { protocolVersion, launchId, homeId, superproject, role, phase, grant, expiresAt } = fields;
  requireProtocolVersion(protocolVersion);
  requireField(nonemptyText(launchId), 'launchId');
  requireField(nonemptyText(homeId), 'homeId');
  requireField(absolutePath(superproject), 'superproject');
  requireField(ROLES.has(role), 'role');
  requireField(phase === null || typeof phase === 'string', 'phase');
  requireField(Number.isFinite(isoTime(expiresAt)), 'expiresAt');
  return { protocolVersion, launchId, homeId, superproject, role, phase, grant: canonicalGrant(grant), expiresAt };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function recordBytes(record) {
  return Buffer.from(JSON.stringify(record), 'utf8');
}

export function encodeBindingRecord(fields) {
  const record = canonicalRecord(fields);
  requireField(record.protocolVersion === GIT_READ_PROTOCOL, 'protocolVersion');
  const bytes = recordBytes(record);
  return { bytes, digest: sha256(bytes) };
}

/** Returns the parsed fields on success or a refusal reason string. */
export function decodeBindingRecord(bytes, expectedDigest) {
  try {
    if (!(bytes instanceof Uint8Array) || sha256(bytes) !== expectedDigest) return 'corrupt-binding';
    const fields = parseBindingJson('git binding record', bytes);
    requireProtocolVersion(fields?.protocolVersion);
    if (fields.protocolVersion !== GIT_READ_PROTOCOL) return 'protocol-mismatch';
    const record = canonicalRecord(fields);
    // D31 binds the exact published bytes, including the canonical shape and ordering.
    return recordBytes(record).equals(bytes) ? record : 'corrupt-binding';
  } catch {
    return 'corrupt-binding';
  }
}

export function newBindingToken() {
  return randomBytes(32).toString('base64url');
}

function validToken(token) {
  return typeof token === 'string' && token.length === 43 && TOKEN.test(token);
}

export function tokenKey(token) {
  requireField(validToken(token), 'token');
  return sha256(token);
}

export function gitReadRegistryDir(stateDir) {
  requireField(absolutePath(stateDir) && path.basename(path.resolve(stateDir)) === 'state', 'stateDir');
  return path.join(stateDir, REGISTRY);
}

function bindingDirectory(stateDir, registryDir) {
  const directory = gitReadRegistryDir(stateDir);
  requireField(registryDir === undefined || registryDir === directory, 'registryDir');
  return directory;
}

export function launchIdHash(launchId) {
  requireField(nonemptyText(launchId), 'launchId');
  return sha256(launchId);
}

function launchPath(directory, launchId) {
  return path.join(directory, `launch-${launchIdHash(launchId)}.json`);
}

function readLaunch(file, launchId) {
  try {
    requireField(fs.lstatSync(file).isFile(), 'launch record');
    const launch = parseBindingJson(file, fs.readFileSync(file));
    const keys = ['launchId', 'tokenKey', 'retiredAt'];
    const hasWorker = launch !== null && Object.hasOwn(launch, 'worker');
    if (hasWorker) keys.push('worker');
    requireKeys(launch, 'launch record', keys);
    if (hasWorker) validateWorkerGeneration(launch.worker);
    requireField(launch.launchId === launchId, 'launchId');
    requireField(launch.tokenKey === null ? launch.retiredAt !== null : (
      typeof launch.tokenKey === 'string' && launch.tokenKey.length === 64 && DIGEST.test(launch.tokenKey)
    ), 'tokenKey');
    requireField(launch.retiredAt === null || Number.isFinite(isoTime(launch.retiredAt)), 'retiredAt');
    return launch;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function withLaunchLock(stateDir, launchId, update) {
  // D32 serializes the launch record's read and replacement across worker, stop and sweep.
  const digest = directoryDigest(path.dirname(path.resolve(stateDir)), { suffix: launchId });
  requireField(digest !== null, 'stateDir');
  const address = kernelLockAddress(REGISTRY, digest);
  if (!address) throw new Error('Git-read launch locking is unsupported on this platform');
  const lock = await acquireKernelLock({
    address, holder: {}, waitMs: 2000, retryMs: 20, answerTimeoutMs: 20,
    parseAnswer: () => null, label: 'Git-read launch lock',
  });
  if (!lock.held) throw new Error('Git-read launch lock is busy');
  try {
    return update();
  } finally {
    await lock.release();
  }
}

function validateRegistration(registration) {
  requireKeys(registration, 'registration', ['protocolVersion', 'launchId', 'runDir', 'recordFile', 'digest', 'expiresAt']);
  requireProtocolVersion(registration.protocolVersion);
  requireField(nonemptyText(registration.launchId), 'launchId');
  requireField(absolutePath(registration.runDir), 'runDir');
  requireField(absolutePath(registration.recordFile), 'recordFile');
  requireField(typeof registration.digest === 'string' && registration.digest.length === 64
    && DIGEST.test(registration.digest), 'digest');
  requireField(Number.isFinite(isoTime(registration.expiresAt)), 'expiresAt');
}

export async function activateBinding({
  stateDir, registryDir, token, runDir, recordFile, digest, launchId, expiresAt, worker,
}, { afterLaunchPublished } = {}) {
  const directory = bindingDirectory(stateDir, registryDir);
  const key = tokenKey(token);
  const launch = launchPath(directory, launchId);
  const file = path.join(directory, `${key}.json`);
  const registration = { protocolVersion: GIT_READ_PROTOCOL, launchId, runDir, recordFile, digest, expiresAt };
  validateRegistration(registration);
  const generation = validateWorkerGeneration(worker);
  const writer = stateDirWriter(stateDir);
  const published = await withLaunchLock(stateDir, launchId, () => {
    if (launchRetirementMarked({ stateDir, launchId })) return false;
    const current = readLaunch(launch, launchId);
    if (current?.retiredAt) return false;
    // D32 gives stop and sweep a locator before the bearer can resolve.
    // D35 keeps the first generation, including when a legacy launch lacks one.
    const initial = { launchId, retiredAt: null, worker: generation };
    writeHomeJsonAtomic(writer, REGISTRY, launch, { ...(current ?? initial), tokenKey: key });
    return true;
  });
  if (!published) return { ok: false, reason: 'retired-binding' };

  await afterLaunchPublished?.();
  writeHomeJsonAtomic(writer, REGISTRY, file, registration);
  // D33 relies on retirement winning even if stop ran before the registration was visible.
  if (launchRetirementMarked({ stateDir, launchId }) || readLaunch(launch, launchId)?.retiredAt) {
    removeRegistration(writer, file);
    return { ok: false, reason: 'retired-binding' };
  }
  return { ok: true };
}

function removeRegistration(writer, file) {
  try {
    writer.unlinkSync(REGISTRY, file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function retireLaunch({ stateDir, registryDir, launchId, now }) {
  const directory = bindingDirectory(stateDir, registryDir);
  const file = launchPath(directory, launchId);
  const instant = new Date(bindingInstant(now));
  const retiredAt = Number.isFinite(instant.getTime()) ? instant.toISOString() : '';
  requireField(Number.isFinite(isoTime(retiredAt)), 'now');
  const writer = stateDirWriter(stateDir);
  await withLaunchLock(stateDir, launchId, () => {
    const current = readLaunch(file, launchId);
    const key = current?.tokenKey ?? null;
    if (!current?.retiredAt) {
      writeHomeJsonAtomic(writer, REGISTRY, file, { ...current, launchId, tokenKey: key, retiredAt });
    }
    if (key !== null) removeRegistration(writer, path.join(directory, `${key}.json`));
  });
}

function refuse(reason) {
  return { ok: false, outcome: 'git-evidence-unavailable', reason };
}

function readRegistration(file) {
  try {
    if (!fs.lstatSync(file).isFile()) return { reason: 'corrupt-binding' };
    return { registration: parseBindingJson(file, fs.readFileSync(file)) };
  } catch (error) {
    return { reason: error.code === 'ENOENT' ? 'unknown-binding' : 'corrupt-binding' };
  }
}

function readRunRecord(runDir, recordFile) {
  const physicalRunDir = fs.realpathSync.native(runDir);
  const physicalFile = fs.realpathSync.native(recordFile);
  const relative = path.relative(physicalRunDir, physicalFile);
  // D31 confines record reads to the allocated run even when the index names an alias.
  requireField(relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative), 'recordFile');
  requireField(fs.statSync(physicalFile).isFile(), 'recordFile');
  return fs.readFileSync(physicalFile);
}

export function bindingInstant(now) {
  return now instanceof Date ? now.getTime() : typeof now === 'number' ? now : isoTime(now);
}

/** Verifies a trusted lookup result and, for bearer lookups, its launch token key. */
export function resolveRegisteredBinding({
  stateDir, registryDir, registration, expectedHomeId, now, liveness = runLiveness, identity,
}, expectedTokenKey) {
  const directory = bindingDirectory(stateDir, registryDir);
  let launch;
  try {
    const launchId = registration?.launchId;
    if (launchRetirementMarked({ stateDir, launchId })) return refuse('retired-binding');
    launch = readLaunch(launchPath(directory, launchId), launchId);
    if (launch?.retiredAt) return refuse('retired-binding');
    if (!launch?.worker || (expectedTokenKey !== undefined && launch.tokenKey !== expectedTokenKey)) {
      return refuse('corrupt-binding');
    }
  } catch {
    return refuse('corrupt-binding');
  }

  const instant = bindingInstant(now);
  requireField(Number.isFinite(instant), 'now');
  let record;
  try {
    validateRegistration(registration);
    if (registration.protocolVersion !== GIT_READ_PROTOCOL) return refuse('protocol-mismatch');
    record = decodeBindingRecord(readRunRecord(registration.runDir, registration.recordFile), registration.digest);
  } catch {
    return refuse('corrupt-binding');
  }

  if (typeof record === 'string') return refuse(record);
  const { digest, launchId, runDir, expiresAt } = registration;
  if (record.launchId !== launchId || record.expiresAt !== expiresAt) return refuse('corrupt-binding');
  if (record.homeId !== expectedHomeId) return refuse('home-mismatch');
  if (isoTime(expiresAt) <= instant) return refuse('expired-binding');
  // D31 preserves the liveness helper's fail-open sandbox behavior for run state.
  const { state, processMayBeAlive } = liveness({ runDir });
  if (state !== 'running' && !(state === 'unverified' && processMayBeAlive === true)) {
    return refuse('stale-binding');
  }
  if (!workerGenerationIsAlive(launch.worker, runDir, identity)) return refuse('stale-binding');
  // D35 checks for a verdict after probing, when the worker could have started closing the run.
  try {
    if (readJsonFileSync(path.join(runDir, 'meta.json'))?.status) return refuse('stale-binding');
  } catch (error) {
    if (error.code !== 'ENOENT') return refuse('stale-binding');
  }
  return { ok: true, record, digest, launchId, runDir };
}

export function resolveBinding({ stateDir, registryDir, token, expectedHomeId, now, liveness, identity }) {
  if (!validToken(token)) return refuse('bad-binding');
  const directory = bindingDirectory(stateDir, registryDir);
  const key = tokenKey(token);
  const { registration, reason } = readRegistration(path.join(directory, `${key}.json`));
  if (reason) return refuse(reason);
  return resolveRegisteredBinding({ stateDir, registryDir, registration, expectedHomeId, now, liveness, identity }, key);
}
