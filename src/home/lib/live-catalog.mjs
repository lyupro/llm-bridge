/**
 * Reads the OW-116 version 1 catalog of live-run candidates for one runs root.
 *
 * .live-catalog-activation.json holds { mode, generation }, with mode "legacy" or "catalog".
 * Catalog mode requires a non-blank string generation. It identifies a cutover or rebuild
 * and must match the generation in the separately published .live-catalog.json snapshot.
 * A missing activation record or explicit legacy mode leaves discovery to the full scan.
 *
 * The snapshot holds { schema: 1, generation, checksum, entries }. An entry is
 * { locator, registrationIdentity? }. A locator has two portable path segments separated by
 * a forward slash (project/run). Validation is lexical so the reader never visits run paths.
 * The optional registration identity is a string or null, reserved for S3.
 * The checksum is lowercase hexadecimal SHA-256 of UTF-8 compact JSON for the array of
 * [locator, registrationIdentity ?? null] pairs in snapshot order. Object key order and
 * snapshot whitespace do not affect it.
 *
 * D1 requires unknown coverage when the managed snapshot is lost or candidate work exceeds
 * the ceiling. Only a verified empty snapshot of the activated generation means idle.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readJsonFileSync } from './json-file.mjs';

export const ACTIVATION_FILE = '.live-catalog-activation.json';
// The record's field already on disk keeps its spelling here, in one place for home and CLI readers.
export const ACTIVATION_STRATEGY_KEY = 'mode';
export const SNAPSHOT_FILE = '.live-catalog.json';
export const SCHEMA = 1;
export const MAX_ENTRIES = 1_024;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasGeneration = (value) => typeof value === 'string' && value.trim().length > 0;
const unknown = (reason) => Object.freeze({ coverage: 'unknown', reason });

function readFailure(record, error) {
  if (error.code === 'ENOENT') return `${record} is missing`;
  if (error.cause instanceof SyntaxError) return `${record} is malformed JSON`;
  return `${record} is unreadable (${error.code ?? 'read failed'})`;
}

export function validLocator(locator) {
  if (typeof locator !== 'string' || /[\\:<>"|?*\u0000-\u001f]/.test(locator)) return false;
  const segments = locator.split('/');
  // Windows can normalize trailing dots and spaces, including variants of dot segments.
  return segments.length === 2 && segments.every((segment) => segment && !/[. ]$/.test(segment));
}

export function catalogChecksum(entries) {
  const canonical = JSON.stringify(entries.map(({ locator, registrationIdentity }) => [locator, registrationIdentity ?? null]));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function validateLiveCatalogSnapshot(snapshot, generation) {
  if (!isRecord(snapshot) || !Number.isSafeInteger(snapshot.schema)) {
    return unknown('catalog snapshot is malformed');
  }
  if (snapshot.schema !== SCHEMA) return unknown('unsupported catalog schema');
  if (!hasGeneration(snapshot.generation) || !Array.isArray(snapshot.entries)
    || typeof snapshot.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot.checksum)) {
    return unknown('catalog snapshot is malformed');
  }
  if (snapshot.generation !== generation) return unknown('catalog generation mismatch');
  if (snapshot.entries.length > MAX_ENTRIES) {
    return unknown(`catalog entry limit exceeded (maximum ${MAX_ENTRIES})`);
  }

  const entries = [];
  const locators = new Set();
  for (const [index, entry] of snapshot.entries.entries()) {
    if (!isRecord(entry)) return unknown(`catalog entry ${index + 1} is malformed`);
    const { locator, registrationIdentity } = entry;
    if (!validLocator(locator)) return unknown(`catalog entry ${index + 1} has an invalid project/run locator`);
    if (registrationIdentity !== undefined && registrationIdentity !== null && typeof registrationIdentity !== 'string') {
      return unknown(`catalog entry ${index + 1} has an invalid registration identity`);
    }
    if (locators.has(locator)) return unknown(`catalog entry ${index + 1} has a duplicate locator: ${locator}`);
    locators.add(locator);
    entries.push(Object.freeze(registrationIdentity === undefined ? { locator } : { locator, registrationIdentity }));
  }
  if (snapshot.checksum !== catalogChecksum(entries)) return unknown('catalog checksum mismatch');

  if (entries.length === 0) return Object.freeze({ coverage: 'idle', generation });
  return Object.freeze({ coverage: 'candidates', generation, entries: Object.freeze(entries) });
}

function readSnapshot(root, generation) {
  let snapshot;
  try {
    snapshot = readJsonFileSync(path.join(root, SNAPSHOT_FILE));
  } catch (error) {
    return unknown(readFailure('catalog snapshot', error));
  }
  return validateLiveCatalogSnapshot(snapshot, generation);
}

export function readLiveCatalogActivation(root) {
  const activationFile = path.join(root, ACTIVATION_FILE);
  let activation;
  try {
    activation = readJsonFileSync(activationFile);
  } catch (error) {
    if (error.code === 'ENOENT') return Object.freeze({ coverage: 'legacy' });
    return unknown(readFailure('catalog activation record', error));
  }
  const strategy = activation?.[ACTIVATION_STRATEGY_KEY];
  if (strategy === 'legacy') return Object.freeze({ coverage: 'legacy' });
  if (strategy !== 'catalog' || !hasGeneration(activation.generation)) {
    return unknown('catalog activation record is malformed');
  }
  return { coverage: 'catalog', generation: activation.generation };
}

export function readLiveCatalog(root) {
  const activation = readLiveCatalogActivation(root);
  return activation.coverage === 'catalog' ? readSnapshot(root, activation.generation) : activation;
}
