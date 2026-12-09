/** Locates, reads and validates Git-read binding registry records. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseJsonText } from '../json-file.mjs';
import { validateWorkerGeneration } from './git-binding-worker.mjs';

const DIGEST = /^[a-f0-9]{64}$/;
const ISO_TIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function requireField(valid, field) {
  if (!valid) throw new TypeError(`Invalid git binding field: ${field}`);
}

export function parseBindingJson(file, bytes) {
  const text = utf8.decode(bytes);
  // D31 rejects BOM-prefixed input before protocol checks, even though the shared parser strips a BOM.
  requireField(text.charCodeAt(0) !== 0xfeff, 'UTF-8 BOM');
  return parseJsonText(file, text);
}

export function requireKeys(value, field, keys) {
  requireField(value !== null && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Reflect.ownKeys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key)), field);
}

export function nonemptyText(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0');
}

export function absolutePath(value) {
  return nonemptyText(value) && path.isAbsolute(value)
    && (process.platform !== 'win32' || path.parse(value).root.length > 1);
}

export function isoTime(value) {
  if (typeof value !== 'string') return NaN;
  const date = ISO_TIME.exec(value)?.[1];
  if (!date) return NaN;
  const midnight = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(date)) return NaN;
  return Date.parse(value);
}

export function requireProtocolVersion(value) {
  requireField(Number.isSafeInteger(value) && value >= 0, 'protocolVersion');
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function launchIdHash(launchId) {
  requireField(nonemptyText(launchId), 'launchId');
  return sha256(launchId);
}

export function launchPath(directory, launchId) {
  return path.join(directory, `launch-${launchIdHash(launchId)}.json`);
}

export function readLaunch(file, launchId) {
  try {
    requireField(fs.lstatSync(file).isFile(), 'launch record');
    const launch = parseBindingJson(file, fs.readFileSync(file));
    const keys = ['launchId', 'tokenKey', 'retiredAt'];
    const hasWorker = launch !== null && Object.hasOwn(launch, 'worker');
    if (hasWorker) keys.push('worker');
    requireKeys(launch, 'launch record', keys);
    if (hasWorker) validateWorkerGeneration(launch.worker);
    requireField(launchId === undefined
      ? file === launchPath(path.dirname(file), launch.launchId)
      : launch.launchId === launchId, 'launchId');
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

export function validateRegistration(registration) {
  requireKeys(registration, 'registration', ['protocolVersion', 'launchId', 'runDir', 'recordFile', 'digest', 'expiresAt']);
  requireProtocolVersion(registration.protocolVersion);
  requireField(nonemptyText(registration.launchId), 'launchId');
  requireField(absolutePath(registration.runDir), 'runDir');
  requireField(absolutePath(registration.recordFile), 'recordFile');
  requireField(typeof registration.digest === 'string' && registration.digest.length === 64
    && DIGEST.test(registration.digest), 'digest');
  requireField(Number.isFinite(isoTime(registration.expiresAt)), 'expiresAt');
}

export function readRegistration(file) {
  try {
    if (!fs.lstatSync(file).isFile()) return { reason: 'corrupt-binding' };
    return { registration: parseBindingJson(file, fs.readFileSync(file)) };
  } catch (error) {
    return { reason: error.code === 'ENOENT' ? 'unknown-binding' : 'corrupt-binding' };
  }
}
