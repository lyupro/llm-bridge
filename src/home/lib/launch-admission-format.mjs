/** Encodes and authenticates the versioned launch snapshot and its separate one-time receipt. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { parseJsonText } from './json-file.mjs';

export const LAUNCH_ADMISSION_VERSION = 1;
export const LAUNCH_ADMISSION_ISSUER = 'llm-bridge.codex.pre-tool-use.v1';
export const LAUNCH_ADMISSION_KEY_BYTES = 32;
export const LAUNCH_ADMISSION_MAX_BYTES = 8 * 1024 * 1024;
export const LAUNCH_ADMISSION_NAME = /^[0-9a-f]{64}\.bin(?![\s\S])/;
export const LAUNCH_ADMISSION_RECEIPT_OFFSET = 8;
export const LAUNCH_ADMISSION_RECEIPT_BYTES = 16;

const CAPABILITY_PREFIX = `v${LAUNCH_ADMISSION_VERSION}.`;
const HEADER_BYTES = LAUNCH_ADMISSION_RECEIPT_OFFSET + LAUNCH_ADMISSION_RECEIPT_BYTES;
const MAC_BYTES = 32;
const MAX_LIST_ITEMS = 4096;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function launchAdmissionError(code, message) {
  return Object.assign(new Error(message), { code: `EADMISSION${code}` });
}

function badCapability() {
  return launchAdmissionError('CAPABILITY', 'Malformed launch admission capability');
}

function corruptRecord() {
  return launchAdmissionError('CORRUPT', 'Corrupt launch admission record');
}

function requireKey(key) {
  if (!(key instanceof Uint8Array) || key.byteLength !== LAUNCH_ADMISSION_KEY_BYTES) {
    throw badCapability();
  }
}

export function encodeLaunchAdmissionCapability(key) {
  requireKey(key);
  return CAPABILITY_PREFIX + Buffer.from(key).toString('base64url');
}

export function decodeLaunchAdmissionCapability(capability) {
  if (typeof capability !== 'string' || capability.length !== CAPABILITY_PREFIX.length + 43
    || !capability.startsWith(CAPABILITY_PREFIX)) throw badCapability();
  const key = Buffer.from(capability.slice(CAPABILITY_PREFIX.length), 'base64url');
  if (encodeLaunchAdmissionCapability(key) !== capability) throw badCapability();
  return key;
}

export function launchAdmissionRecordName(key) {
  requireKey(key);
  const hash = createHash('sha256').update('llm-bridge:launch-admission:file:v1\0').update(key);
  return `${hash.digest('hex')}.bin`;
}

export function spentLaunchAdmissionReceipt() {
  return Buffer.alloc(LAUNCH_ADMISSION_RECEIPT_BYTES, 0x53);
}

function decodeReceipt(cell) {
  // D18: every byte changes on spend, so a partially overwritten cell fails closed.
  if (cell.every((byte) => byte === 0x50)) return 'pending';
  if (cell.every((byte) => byte === 0x53)) return 'spent';
  throw corruptRecord();
}

function authenticate(record, key, macOffset) {
  return createHmac('sha256', key)
    .update(record.subarray(0, LAUNCH_ADMISSION_RECEIPT_OFFSET))
    .update(record.subarray(HEADER_BYTES, macOffset))
    .digest();
}

function requireTimestamp(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid launch admission timestamp');
}

function recordEncoder() {
  let size = HEADER_BYTES + MAC_BYTES;
  const chunks = [];

  function reserve(length) {
    if (length > LAUNCH_ADMISSION_MAX_BYTES - size) throw new RangeError('Launch admission record is too large');
    size += length;
  }

  function uint32(value) {
    reserve(4);
    const bytes = Buffer.allocUnsafe(4);
    bytes.writeUInt32BE(value);
    chunks.push(bytes);
  }

  function field(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected launch admission bytes');
    uint32(bytes.byteLength);
    reserve(bytes.byteLength);
    chunks.push(bytes);
  }

  return {
    field,
    text(value) {
      if (typeof value !== 'string' || !value.isWellFormed()) throw new TypeError('Expected launch admission text');
      if (Buffer.byteLength(value, 'utf8') > LAUNCH_ADMISSION_MAX_BYTES - size - 4) {
        throw new RangeError('Launch admission record is too large');
      }
      field(Buffer.from(value, 'utf8'));
    },
    time(value) {
      requireTimestamp(value);
      reserve(8);
      const bytes = Buffer.allocUnsafe(8);
      bytes.writeBigUInt64BE(BigInt(value));
      chunks.push(bytes);
    },
    list(values, item) {
      if (!Array.isArray(values)) throw new TypeError('Expected a launch admission list');
      if (values.length > MAX_LIST_ITEMS) throw new RangeError('Launch admission list is too large');
      uint32(values.length);
      for (const value of values) item(value);
    },
    finish(key) {
      const header = Buffer.alloc(HEADER_BYTES, 0x50);
      header.writeUInt32BE(LAUNCH_ADMISSION_VERSION, 0);
      header.writeUInt32BE(size, 4);
      const record = Buffer.concat([header, ...chunks, Buffer.alloc(MAC_BYTES)], size);
      const macOffset = size - MAC_BYTES;
      authenticate(record, key, macOffset).copy(record, macOffset);
      return record;
    },
  };
}

function canonicalProfile(profile) {
  if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new TypeError('Expected a plain launch admission profile');
  }
  const prototype = Object.getPrototypeOf(profile);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('Expected a plain launch admission profile');
  }
  const keys = Reflect.ownKeys(profile);
  if (keys.some((key) => typeof key !== 'string')) throw new TypeError('Expected profile string keys');
  const entries = keys.sort().map((key) => {
    const value = profile[key];
    if (typeof value !== 'string') throw new TypeError('Expected profile string values');
    return `${JSON.stringify(key)}:${JSON.stringify(value)}`;
  });
  return `{${entries.join(',')}}`;
}

function validatedRequestBinding({ requestAgent, requestTaskFile, activationGeneration }) {
  if (typeof requestAgent !== 'string' || !/^codex-[a-z]+(?![\s\S])/.test(requestAgent)) {
    throw new TypeError('Invalid launch admission request agent');
  }
  if (typeof requestTaskFile !== 'string' || !/^(?:\/|[A-Za-z]:[\\/])/.test(requestTaskFile)) {
    throw new TypeError('Invalid launch admission request task file');
  }
  if (typeof activationGeneration !== 'string' || !/^[A-Za-z0-9._-]{1,128}(?![\s\S])/.test(activationGeneration)) {
    throw new TypeError('Invalid launch admission activation generation');
  }
  return { requestAgent, requestTaskFile, activationGeneration };
}

// V1 uses big-endian integers, counted lists and uint32 lengths for bytes and UTF-8 text.
// A2b2 authenticates the worker argv and one canonical JSON spelling of its resolved profile.
// Plan_85 A2c1c2 authenticates the original request and the bridge activation generation.
export function encodeLaunchAdmissionRecord({ issuer, homeIdentity, issuedAt, expiresAt, binding }, key) {
  requireKey(key);
  const out = recordEncoder();
  out.text(issuer);
  out.text(homeIdentity);
  out.time(issuedAt);
  out.time(expiresAt);
  if (expiresAt <= issuedAt) throw new RangeError('Launch admission expiry must follow issuance');
  out.text(binding.executableIdentity);
  out.list(binding.argv, out.text);
  out.text(binding.cwd);
  out.text(binding.repository);
  out.text(binding.role);
  out.text(binding.access);
  out.text(binding.orderId);
  out.field(binding.taskBytes);
  out.field(binding.promptBytes);
  out.field(binding.schemaBytes);
  out.list(binding.carriedInputs, ({ name, bytes }) => {
    out.text(name);
    out.field(bytes);
  });
  out.text(binding.runDir);
  out.list(binding.workerArgv, out.text);
  out.text(canonicalProfile(binding.profile));
  const { requestAgent, requestTaskFile, activationGeneration } = validatedRequestBinding(binding);
  out.text(requestAgent);
  out.text(requestTaskFile);
  out.text(activationGeneration);
  return out.finish(key);
}

function recordDecoder(record, end) {
  let offset = HEADER_BYTES;

  function take(length) {
    if (length > end - offset) throw corruptRecord();
    const field = record.subarray(offset, offset + length);
    offset += length;
    return field;
  }

  const uint32 = () => take(4).readUInt32BE();
  const field = () => take(uint32());

  return {
    field,
    text() { return utf8.decode(field()); },
    time() {
      const value = Number(take(8).readBigUInt64BE());
      requireTimestamp(value);
      return value;
    },
    list(item, minBytes) {
      const count = uint32();
      if (count > MAX_LIST_ITEMS || count * minBytes > end - offset) throw corruptRecord();
      return Object.freeze(Array.from({ length: count }, item));
    },
    finish() { if (offset !== end) throw corruptRecord(); },
  };
}

function decodeBinding(input) {
  const executableIdentity = input.text();
  const argv = input.list(input.text, 4);
  const cwd = input.text();
  const repository = input.text();
  const role = input.text();
  const access = input.text();
  const orderId = input.text();
  const taskBytes = input.field();
  const promptBytes = input.field();
  const schemaBytes = input.field();
  const carriedInputs = input.list(() => {
    const name = input.text();
    const bytes = input.field();
    return Object.freeze({ name, get bytes() { return Buffer.from(bytes); } });
  }, 8);
  const runDir = input.text();
  const workerArgv = input.list(input.text, 4);
  const profileText = input.text();
  const profile = parseJsonText('launch admission profile', profileText);
  if (canonicalProfile(profile) !== profileText) throw corruptRecord();
  const request = validatedRequestBinding({
    requestAgent: input.text(),
    requestTaskFile: input.text(),
    activationGeneration: input.text(),
  });
  // Node's nonempty byte views cannot be frozen. Copies keep the authenticated backing bytes private.
  return Object.freeze({
    executableIdentity, argv, cwd, repository, role, access, orderId,
    get taskBytes() { return Buffer.from(taskBytes); },
    get promptBytes() { return Buffer.from(promptBytes); },
    get schemaBytes() { return Buffer.from(schemaBytes); },
    carriedInputs, runDir, workerArgv, profile: Object.freeze(profile),
    ...request,
  });
}

export function decodeLaunchAdmissionRecord(bytes, key) {
  requireKey(key);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < HEADER_BYTES + MAC_BYTES
    || bytes.byteLength > LAUNCH_ADMISSION_MAX_BYTES) throw corruptRecord();
  const record = Buffer.alloc(bytes.byteLength);
  record.set(bytes);
  const version = record.readUInt32BE(0);
  const macOffset = record.length - MAC_BYTES;
  if (version !== LAUNCH_ADMISSION_VERSION || record.readUInt32BE(4) !== record.length
    || !timingSafeEqual(authenticate(record, key, macOffset), record.subarray(macOffset))) {
    throw corruptRecord();
  }
  const receipt = decodeReceipt(record.subarray(LAUNCH_ADMISSION_RECEIPT_OFFSET, HEADER_BYTES));
  const input = recordDecoder(record, macOffset);
  try {
    const issuer = input.text();
    const homeIdentity = input.text();
    const issuedAt = input.time();
    const expiresAt = input.time();
    if (expiresAt <= issuedAt) throw corruptRecord();
    const binding = decodeBinding(input);
    input.finish();
    return Object.freeze({ version, issuer, homeIdentity, issuedAt, expiresAt, receipt, binding });
  } catch {
    throw corruptRecord();
  }
}
