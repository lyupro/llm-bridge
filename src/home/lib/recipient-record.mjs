/** Defines the format and strict decoding of the single record that names the enrolled recipient. */
import { createHash } from 'node:crypto';
import { RECIPIENT_HOMES_DIR } from './home-registry.mjs';
import { parseJsonText } from './json-file.mjs';

const RECORD_NAME = 'state/recipient.json';

export const RECIPIENT_RECORD_SCHEMA = 1;
export const RECIPIENT_RECORD_BYTES = 4096;
export const RECIPIENT_STATES = Object.freeze(['preparing', 'enrolling', 'enrolled']);

const ENVELOPE_KEYS = ['schema', 'body', 'sha256'];
const COMMON_KEYS = ['state', 'revision', 'home', 'generation', 'updated_at'];
const ENROLLING_KEYS = [...COMMON_KEYS, 'rules_sha256'];
const ENROLLED_KEYS = [...ENROLLING_KEYS, 'workspace_uuid', 'route', 'login_method', 'enrolled_at'];
// ChatGPT shows workspace ids only as 8-4-4-4-12 lowercase hex; no version or variant is promised.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UTC_TIMESTAMP = /^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const corrupt = (reason) => ({ status: 'corrupt', reason });
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

function hasKeys(object, required, optional = []) {
  return required.every((key) => Object.hasOwn(object, key))
    && Reflect.ownKeys(object).every((key) => required.includes(key) || optional.includes(key));
}

function isUtcTimestamp(value) {
  const match = typeof value === 'string' && UTC_TIMESTAMP.exec(value);
  if (!match) return false;
  const second = `${match[1]}.000Z`;
  const timestamp = Date.parse(second);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === second;
}

export function recipientHomePath(generation) {
  return `${RECIPIENT_HOMES_DIR}/codex-home-${generation}`;
}

function bodyProblem(body) {
  if (!isObject(body) || !RECIPIENT_STATES.includes(body.state)) return 'invalid body fields';
  const preparing = body.state === 'preparing';
  const enrolled = body.state === 'enrolled';
  const required = enrolled ? ENROLLED_KEYS : preparing ? COMMON_KEYS : ENROLLING_KEYS;
  const optional = enrolled ? [] : ['workspace_uuid'];
  if (!hasKeys(body, required, optional)) return 'invalid body keys';

  if (!matches(body.revision, /^[0-9a-f]{32}$/)
    || !isPositiveInteger(body.generation)
    || body.home !== recipientHomePath(body.generation)
    || !isUtcTimestamp(body.updated_at)
    || (!preparing && !matches(body.rules_sha256, /^[0-9a-f]{64}$/))
    || (Object.hasOwn(body, 'workspace_uuid') && !matches(body.workspace_uuid, UUID))) {
    return 'invalid body fields';
  }
  if (enrolled && (body.route !== 'openai-builtin' || body.login_method !== 'chatgpt'
    || !isUtcTimestamp(body.enrolled_at))) {
    return 'invalid body fields';
  }
  return null;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    const members = Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    ));
    return `{${members.join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Invalid JSON number');
  return JSON.stringify(value);
}

function bodyChecksum(body) {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

function hasDuplicateKeys(line) {
  // The JSON parser discards earlier values for a repeated key, hiding them from the checksum.
  const scopes = [];
  for (const [token] of line.matchAll(/"(?:[^"\\]|\\.)*"(?:[ \t]*:)?|[{}]/g)) {
    if (token === '{') scopes.push(new Set());
    else if (token === '}') scopes.pop();
    else if (token.endsWith(':')) {
      const key = parseJsonText(RECORD_NAME, token.slice(0, -1));
      const keys = scopes.at(-1);
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

export function encodeRecipientRecord(body) {
  if (!isObject(body)) throw new TypeError('invalid body fields');
  // Snapshot the own properties before checking them so the envelope and checksum see the same values.
  const record = Object.fromEntries(Reflect.ownKeys(body).map((key) => [key, body[key]]));
  const problem = bodyProblem(record);
  if (problem) throw new TypeError(problem);

  const sha256 = bodyChecksum(record);
  const line = Buffer.from(`${JSON.stringify({ schema: RECIPIENT_RECORD_SCHEMA, body: record, sha256 })}\n`, 'utf8');
  if (line.length > RECIPIENT_RECORD_BYTES) throw new RangeError('recipient record does not fit');
  const bytes = Buffer.alloc(RECIPIENT_RECORD_BYTES, 0x20);
  line.copy(bytes);
  return bytes;
}

export function decodeRecipientRecord(bytes) {
  if (bytes === null || bytes === undefined) return { status: 'missing' };
  if (!(bytes instanceof Uint8Array) || bytes.length !== RECIPIENT_RECORD_BYTES) {
    return corrupt('wrong record length');
  }
  const newline = bytes.indexOf(0x0a);
  if (newline === -1) return corrupt('missing newline');
  if (bytes.subarray(newline + 1).some((byte) => byte !== 0x20)) return corrupt('invalid padding');

  let line;
  let envelope;
  try {
    line = utf8.decode(bytes.subarray(0, newline));
    if (line.includes('\r')) return corrupt('invalid JSON');
    envelope = parseJsonText(RECORD_NAME, line);
  } catch {
    return corrupt('invalid JSON');
  }
  if (hasDuplicateKeys(line)) return corrupt('duplicate JSON key');
  if (!isObject(envelope) || !hasKeys(envelope, ENVELOPE_KEYS)) return corrupt('invalid envelope keys');
  const { schema, body, sha256 } = envelope;
  if (!isPositiveInteger(schema) || !isObject(body) || !matches(sha256, /^[0-9a-f]{64}$/)) {
    return corrupt('invalid envelope fields');
  }
  let checksum;
  try {
    checksum = bodyChecksum(body);
  } catch {
    return corrupt('invalid envelope fields');
  }
  if (checksum !== sha256) return corrupt('checksum mismatch');
  if (schema !== RECIPIENT_RECORD_SCHEMA) return { status: 'unsupported', schema };

  const problem = bodyProblem(body);
  if (problem) return corrupt(problem);
  return { status: body.state, body };
}
