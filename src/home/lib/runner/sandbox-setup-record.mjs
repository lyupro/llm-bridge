/** OW-134 D5: the shared setup record and the decision made while holding its setup lock. */
import { parseJsonText } from '../json-file.mjs';

export const SANDBOX_SETUP_FORMAT = 1;
export const SANDBOX_POSITIVE_FORMAT = 1;
export const SANDBOX_SETUP_MAX_BYTES = 65536;
export const SANDBOX_SETUP_MAX_MODES = 8;
export const SANDBOX_SETUP_COOLDOWN_MS = 120000;

const KEY = /^[0-9a-f]{64}$/;
const ISO_TIME = /^([0-9]{4}|[+-][0-9]{6})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const WITNESS_STATUSES = new Set(['observed', 'mismatch', 'no-python']);
const STATES = new Set(['pending', 'ready', 'cooldown']);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const isKey = (value) => typeof value === 'string' && KEY.test(value);
const validCooldownReason = (value) => value === null || nonempty(value);

function validTime(value) {
  const date = typeof value === 'string' && ISO_TIME.exec(value);
  if (!date || !Number.isFinite(Date.parse(value))) return false;
  // Date.parse can roll an impossible date over into the next month.
  const year = Number(date[1]);
  const month = Number(date[2]);
  const day = Number(date[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= days[month - 1];
}

function isoTime(milliseconds) {
  if (!Number.isFinite(milliseconds) || Math.abs(milliseconds) > 8.64e15) {
    throw new TypeError('Expected finite milliseconds in the ISO time range');
  }
  return new Date(milliseconds).toISOString();
}

// Match the existing sandbox observation stamp without loading its filesystem and lock code.
const validStamp = (stamp) => isObject(stamp) && Object.keys(stamp).length === 2
  && Number.isSafeInteger(stamp.size) && stamp.size >= 0 && Number.isFinite(stamp.mtimeMs);
const validFingerprint = (fingerprint, allowMissing = false) => isObject(fingerprint)
  && Object.keys(fingerprint).length === 2
  && [fingerprint.setupMarker, fingerprint.sandboxUsers].every((stamp) => (
    validStamp(stamp) || (allowMissing && stamp === 'missing')
  ));
const sameStamp = (left, right) => left.size === right.size && left.mtimeMs === right.mtimeMs;
const sameFingerprint = (left, right) => validFingerprint(left) && validFingerprint(right)
  && sameStamp(left.setupMarker, right.setupMarker) && sameStamp(left.sandboxUsers, right.sandboxUsers);

function validWitness(witness) {
  if (!isObject(witness) || !WITNESS_STATUSES.has(witness.status)) return false;
  try {
    const json = JSON.stringify(witness);
    return typeof json === 'string' && Buffer.byteLength(json) <= 4096;
  } catch {
    return false;
  }
}

const validObservation = (observation) => isObject(observation) && observation.outcome === 'alive'
  && validTime(observation.observedAt) && nonempty(observation.runFolder)
  && observation.runFolder.length <= 1024 && validWitness(observation.witness);
const validModes = (modes) => isObject(modes) && Object.entries(modes).every(([key, observation]) => (
  isKey(key) && validObservation(observation)
));

function makeRecord({ setupKey, token, now, cooldownReason = null }, state) {
  if (!isKey(setupKey) || !nonempty(token) || !validCooldownReason(cooldownReason)) {
    throw new TypeError('Expected a setup key, a token and a valid cooldown reason');
  }
  const at = isoTime(now);
  return { format: SANDBOX_SETUP_FORMAT, setupKey, state, token, at, retryAt: null, cooldownReason, positives: null };
}

function boundedRecord(record) {
  if (Buffer.byteLength(JSON.stringify(record)) > SANDBOX_SETUP_MAX_BYTES) {
    throw new TypeError('Sandbox setup record exceeds the byte limit');
  }
  return record;
}

export function pendingSandboxSetup(options) {
  return boundedRecord(makeRecord(options, 'pending'));
}

export function readySandboxSetup({ modeKey, fingerprint, observation, retained = {}, ...options }) {
  const record = makeRecord(options, 'ready');
  if (!isKey(modeKey) || (fingerprint !== null && !validFingerprint(fingerprint, true))
    || (observation !== null && !validObservation(observation)) || !validModes(retained)) {
    throw new TypeError('Expected a mode key, a valid fingerprint, observation and retained modes');
  }
  if (observation === null || !validFingerprint(fingerprint)) return boundedRecord(record);

  // Reserve a slot for the new result even if the caller's clock puts it before every sibling.
  const siblings = Object.entries(retained).filter(([key]) => key !== modeKey);
  siblings.sort(([leftKey, left], [rightKey, right]) => (
    Date.parse(left.observedAt) - Date.parse(right.observedAt) || (leftKey < rightKey ? -1 : 1)
  ));
  const { outcome, observedAt, runFolder, witness } = observation;
  record.positives = {
    format: SANDBOX_POSITIVE_FORMAT,
    fingerprint,
    modes: Object.fromEntries([
      ...siblings.slice(1 - SANDBOX_SETUP_MAX_MODES),
      [modeKey, { outcome, observedAt, runFolder, witness }],
    ]),
  };
  return boundedRecord(record);
}

export function cooldownSandboxSetup({ retryAt, ...options }) {
  const record = makeRecord(options, 'cooldown');
  if (typeof retryAt === 'number') retryAt = isoTime(retryAt);
  if (!validTime(retryAt)) throw new TypeError('Expected an ISO retry time');
  record.retryAt = retryAt;
  return boundedRecord(record);
}

const unreadable = (reason) => ({ kind: 'unreadable', reason });

function parsePositives(value) {
  if (!isObject(value) || value.format !== SANDBOX_POSITIVE_FORMAT
    || !validFingerprint(value.fingerprint) || !validModes(value.modes)
    || Object.keys(value.modes).length > SANDBOX_SETUP_MAX_MODES) return null;
  return { format: value.format, fingerprint: value.fingerprint, modes: value.modes };
}

export function parseSandboxSetup(bytes, setupKey) {
  if (!isKey(setupKey)) throw new TypeError('Expected a sandbox setup key');
  if (bytes === null) return { kind: 'missing' };
  if (!Buffer.isBuffer(bytes)) throw new TypeError('Expected a Buffer or null');
  if (bytes.length > SANDBOX_SETUP_MAX_BYTES) return unreadable('too-large');
  let text;
  try {
    text = utf8.decode(bytes);
  } catch {
    return unreadable('invalid-utf8');
  }
  if (text.startsWith('\uFEFF')) return unreadable('bom');

  let value;
  try {
    value = parseJsonText('sandbox setup record', text);
  } catch {
    return unreadable('invalid-json');
  }
  if (!isObject(value) || value.format !== SANDBOX_SETUP_FORMAT || !isKey(value.setupKey)
    || !nonempty(value.token) || !validCooldownReason(value.cooldownReason) || !Object.hasOwn(value, 'positives')) {
    return unreadable('invalid-record');
  }
  const { format, setupKey: recordKey, state, token, at, retryAt, cooldownReason, positives } = value;
  if (recordKey !== setupKey) return unreadable('setup-key-mismatch');
  if (!STATES.has(state)) return unreadable('unknown-state');
  if (!validTime(at) || (state === 'cooldown' ? !validTime(retryAt) : retryAt !== null)) {
    return unreadable('invalid-time');
  }
  return {
    kind: 'record',
    // D5: optional cache data can expire independently of the coordination state and its deadline.
    record: { format, setupKey, state, token, at, retryAt, cooldownReason, positives: state === 'ready' ? parsePositives(positives) : null },
  };
}

const check = (retained = {}) => ({ action: 'check', retained });
const anchor = (reason, now) => ({
  action: 'anchor', reason, retryAt: isoTime(now + SANDBOX_SETUP_COOLDOWN_MS),
});

export function decideSandboxSetup({ parsed, now, modeKey, fingerprint, forceLive }) {
  isoTime(now);
  if (parsed.kind === 'missing') return check();
  if (parsed.kind === 'unreadable') return anchor(parsed.reason, now);
  const { state, retryAt, cooldownReason, positives } = parsed.record;
  // A reader reaches this decision only under the lock, so pending means its writer died.
  if (state === 'pending') return anchor('abandoned-pending', now);
  if (state === 'cooldown') {
    const remaining = Date.parse(retryAt) - now;
    if (remaining <= 0) return check();
    if (remaining <= SANDBOX_SETUP_COOLDOWN_MS) return { action: 'defer', retryAt };
    // D5 repairs a clock-shifted deadline once so it cannot defer a live check forever.
    return cooldownReason === 'future-deadline' ? check() : anchor('future-deadline', now);
  }
  if (forceLive || !positives || !sameFingerprint(positives.fingerprint, fingerprint)) return check();
  const observation = Object.hasOwn(positives.modes, modeKey) ? positives.modes[modeKey] : null;
  if (observation && Date.parse(observation.observedAt) <= now) return { action: 'hit', observation };
  return check(Object.fromEntries(Object.entries(positives.modes).filter(([key, sibling]) => (
    key !== modeKey && Date.parse(sibling.observedAt) <= now
  ))));
}
