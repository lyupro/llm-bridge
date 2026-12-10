/** Owns the durable reservation and permit journal shared by the two Plan_84 D14 checks. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants, fsyncSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

const reasonCodes = Object.freeze({
  bodyInvalid: 'body-invalid',
  costExhausted: 'cost-exhausted',
  countExhausted: 'count-exhausted',
  ledgerCorrupt: 'ledger-corrupt',
  ledgerLocked: 'ledger-locked',
  manifestMismatch: 'manifest-mismatch',
  modelNotAllowed: 'model-not-allowed',
  permitExpired: 'permit-expired',
  permitInvalid: 'permit-invalid',
  permitReplayed: 'permit-replayed',
  permitUnknown: 'permit-unknown',
  requestMismatch: 'request-mismatch',
  reservationIdCollision: 'reservation-id-collision',
  tokensOverBound: 'tokens-over-bound',
});
export const ledgerReasons = Object.freeze(Object.values(reasonCodes));

const permitLifetimeMs = 30_000;
// Plan_84 S4c4 order 1b acceptance found that overlapping OpenCode and proxy calls need time to serialize.
const lockWaitBudgetMs = 2000;
const lockRetryDelayMs = 10;
const lockWait = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
const tokensPerMillion = 1_000_000n;
const digestPattern = /^[0-9a-f]{64}$/u;
const idPattern = /^[0-9a-f]{32}$/u;
const labelPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const label = (value) => typeof value === 'string' && labelPattern.test(value);
const validAttempt = (value) => positiveInteger(value) || label(value);
const reject = (reason) => ({ ok: false, reason });
const errorFor = (code) => Object.assign(new Error(code), { code });

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasFields(value, fields) {
  return isRecord(value) && Reflect.ownKeys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field));
}

function numericFields(value, fields) {
  if (!hasFields(value, fields)) throw new TypeError('Invalid manifest fields');
  const entries = fields.map((field) => [field, value[field]]);
  if (entries.some(([, number]) => !positiveInteger(number))) {
    throw new TypeError('Manifest bounds and prices must be positive safe integers');
  }
  return Object.freeze(Object.fromEntries(entries));
}

/** Prices use integer inputMicrosPerMillion and outputMicrosPerMillion fields. */
export function createManifest(input) {
  if (!hasFields(input, ['runId', 'destination', 'models', 'maxRequests', 'maxCostMicros', 'prices'])) {
    throw new TypeError('Invalid manifest fields');
  }
  const { runId, destination, models, maxRequests, maxCostMicros, prices } = input;
  if (typeof runId !== 'string' || runId.trim() === '') throw new TypeError('Invalid run ID');
  const loopback = typeof destination === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(destination);
  if (destination !== 'https://api.anthropic.com' && (!loopback || Number(loopback[1]) > 65_535)) {
    throw new TypeError('Invalid destination origin');
  }
  if (!positiveInteger(maxRequests) || !positiveInteger(maxCostMicros)) {
    throw new TypeError('Manifest limits must be positive safe integers');
  }
  const ids = isRecord(models) ? Reflect.ownKeys(models) : [];
  if (!ids.length || ids.some((id) => typeof id !== 'string' || id.trim() === '') || !hasFields(prices, ids)) {
    throw new TypeError('Models and prices must name the same wire IDs');
  }
  ids.sort();
  const canonical = {
    runId, destination, maxRequests, maxCostMicros,
    models: Object.freeze(Object.fromEntries(ids.map((id) => [
      id, numericFields(models[id], ['maxInputTokens', 'maxOutputTokens']),
    ]))),
    prices: Object.freeze(Object.fromEntries(ids.map((id) => [
      id, numericFields(prices[id], ['inputMicrosPerMillion', 'outputMicrosPerMillion']),
    ]))),
  };
  const digest = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  return Object.freeze({ ...canonical, digest });
}

function exactCost(manifest, model, maxTokens) {
  if (typeof model !== 'string' || !Object.hasOwn(manifest.models, model)) {
    throw errorFor(reasonCodes.modelNotAllowed);
  }
  const { maxInputTokens, maxOutputTokens } = manifest.models[model];
  if (!positiveInteger(maxTokens)) throw errorFor(reasonCodes.bodyInvalid);
  if (maxTokens > maxOutputTokens) throw errorFor(reasonCodes.tokensOverBound);
  const { inputMicrosPerMillion, outputMicrosPerMillion } = manifest.prices[model];
  // D14's price ceiling must round up even when the intermediate product exceeds Number precision.
  const roundUp = (tokens, price) => (BigInt(tokens) * BigInt(price) + tokensPerMillion - 1n) / tokensPerMillion;
  return roundUp(maxInputTokens, inputMicrosPerMillion) + roundUp(maxTokens, outputMicrosPerMillion);
}

export function worstCaseCostMicros(manifest, { model, maxTokens }) {
  const cost = exactCost(manifest, model, maxTokens);
  if (cost > BigInt(Number.MAX_SAFE_INTEGER)) throw errorFor(reasonCodes.costExhausted);
  return Number(cost);
}

// Both layers supply the same selection of headers as a name-to-value object, with arrays
// preserving the order of repeated values. Path and query are the raw request-target components.
function requestDigest({ method, path, query, headers }, bytes) {
  if (typeof method !== 'string' || !method || typeof path !== 'string' || !path ||
      typeof query !== 'string' || !isRecord(headers) || !bytes) return null;
  const listed = new Map();
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'x-api-key') continue;
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/u.test(lower) || listed.has(lower)) return null;
    const values = Array.isArray(value) ? [...value] : [value];
    if (!values.length || values.some((entry) => typeof entry !== 'string')) return null;
    listed.set(lower, values);
  }
  // The arbiter binds the received wire request. JSON frames the metadata before the untouched bytes.
  const fields = [...listed.keys()].sort().map((name) => [name, listed.get(name)]);
  return createHash('sha256').update(JSON.stringify([method, path, query, fields])).update('\n')
    .update(bytes).digest('hex');
}

function requestBody(bytes) {
  const source = utf8.decode(bytes);
  const body = JSON.parse(source);
  if (!isRecord(body) || typeof body.model !== 'string' || !positiveInteger(body.max_tokens)) {
    throw errorFor(reasonCodes.bodyInvalid);
  }
  // A downstream parser could choose a different occurrence of a repeated billing field.
  const seen = new Set();
  let depth = 0;
  for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?|[{}\[\]]/gsu)) {
    if (token === '{' || token === '[') depth += 1;
    if (token === '}' || token === ']') depth -= 1;
    if (depth !== 1 || !token.endsWith(':')) continue;
    const key = JSON.parse(token.slice(0, -1));
    if (key !== 'model' && key !== 'max_tokens') continue;
    if (seen.has(key)) throw errorFor(reasonCodes.bodyInvalid);
    seen.add(key);
  }
  return body;
}

function append(file, flags, record) {
  const fd = openSync(file, flags, 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function withLock(file, operation) {
  const lock = `${file}.lock`;
  const deadline = performance.now() + lockWaitBudgetMs;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx', 0o600));
      break;
    } catch (error) {
      // Windows reports a lock file that is being deleted as EPERM or EACCES rather than EEXIST.
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) return reject(reasonCodes.ledgerLocked);
    }
    const remaining = deadline - performance.now();
    if (remaining > 0) Atomics.wait(lockWait, 0, 0, Math.min(lockRetryDelayMs, remaining));
    if (performance.now() >= deadline) return reject(reasonCodes.ledgerLocked);
  }
  // An interrupted or uncertain commit leaves the lock in place. The arbiter requires a stop
  // on uncertain consumption, so no age-based recovery can let another process forward.
  try {
    const result = operation();
    unlinkSync(lock);
    return result;
  } catch {
    return reject(reasonCodes.ledgerLocked);
  }
}

function readLedger(file, manifest) {
  const source = readFileSync(file, 'utf8');
  if (!source.endsWith('\n')) return reject(reasonCodes.ledgerCorrupt);
  const lines = source.slice(0, -1).split('\n');
  const reservations = new Map();
  const consumed = new Set();
  let cost = 0;
  try {
    for (const [index, line] of lines.entries()) {
      const record = JSON.parse(line);
      if (!isRecord(record) || JSON.stringify(record) !== line) return reject(reasonCodes.ledgerCorrupt);
      if (index === 0) {
        if (!hasFields(record, ['type', 'manifestDigest']) || record.type !== 'manifest' ||
            typeof record.manifestDigest !== 'string' || !digestPattern.test(record.manifestDigest)) {
          return reject(reasonCodes.ledgerCorrupt);
        }
        if (record.manifestDigest !== manifest.digest) return reject(reasonCodes.manifestMismatch);
      } else if (record.type === 'reservation') {
        if (!hasFields(record, ['type', 'id', 'attempt', 'kind', 'requestDigest', 'cost', 'expiresAt']) ||
            typeof record.id !== 'string' || !idPattern.test(record.id) || reservations.has(record.id) ||
            !validAttempt(record.attempt) || !label(record.kind) || typeof record.requestDigest !== 'string' ||
            !digestPattern.test(record.requestDigest) || !positiveInteger(record.expiresAt) ||
            !positiveInteger(record.cost) || record.cost > manifest.maxCostMicros - cost ||
            reservations.size >= manifest.maxRequests) return reject(reasonCodes.ledgerCorrupt);
        reservations.set(record.id, record);
        cost += record.cost;
      } else if (record.type === 'consumption') {
        const reservation = reservations.get(record.id);
        if (!hasFields(record, ['type', 'id', 'consumedAt']) || !reservation || consumed.has(record.id) ||
            !positiveInteger(record.consumedAt) || record.consumedAt >= reservation.expiresAt) {
          return reject(reasonCodes.ledgerCorrupt);
        }
        consumed.add(record.id);
      } else {
        return reject(reasonCodes.ledgerCorrupt);
      }
    }
  } catch {
    return reject(reasonCodes.ledgerCorrupt);
  }
  return { ok: true, reservations, consumed, cost };
}

export function openLedger(file, manifest, { secret }) {
  if (!Buffer.isBuffer(secret) || secret.length !== 32) throw new TypeError('Expected a 32-byte secret');
  // Revalidate the canonical snapshot so each process enforces the limits named by the digest.
  const { digest, ...input } = manifest;
  manifest = createManifest(input);
  if (manifest.digest !== digest) throw errorFor(reasonCodes.manifestMismatch);
  const key = Buffer.from(secret);
  file = resolve(file);
  const opened = withLock(file, () => {
    try {
      append(file, 'wx', { type: 'manifest', manifestDigest: digest });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    return readLedger(file, manifest);
  });
  if (!opened.ok) throw errorFor(opened.reason);

  const authenticate = ({ id, requestDigest: request, expiresAt }) => createHmac('sha256', key)
    .update(JSON.stringify([id, request, digest, expiresAt])).digest();
  const transact = (operation) => withLock(file, () => {
    const state = readLedger(file, manifest);
    if (!state.ok) return reject(reasonCodes.ledgerCorrupt);
    return operation(state);
  });
  const appendRecord = (record) => append(file, constants.O_WRONLY | constants.O_APPEND, record);

  return Object.freeze({
    reserve(request) {
      return transact(({ reservations, cost }) => {
        if (reservations.size >= manifest.maxRequests) return reject(reasonCodes.countExhausted);
        if (!isRecord(request)) return reject(reasonCodes.bodyInvalid);
        const { attempt, kind, bodyBytes } = request;
        if (!validAttempt(attempt) || !label(kind) || !(bodyBytes instanceof Uint8Array)) {
          return reject(reasonCodes.bodyInvalid);
        }
        const bytes = Buffer.from(bodyBytes);
        const hash = requestDigest(request, bytes);
        if (!hash) return reject(reasonCodes.bodyInvalid);
        let needed;
        try {
          const body = requestBody(bytes);
          needed = exactCost(manifest, body.model, body.max_tokens);
        } catch (error) {
          if (error.code === reasonCodes.modelNotAllowed || error.code === reasonCodes.tokensOverBound) {
            return reject(error.code);
          }
          return reject(reasonCodes.bodyInvalid);
        }
        if (needed > BigInt(manifest.maxCostMicros - cost)) return reject(reasonCodes.costExhausted);
        const id = randomBytes(16).toString('hex');
        if (reservations.has(id)) throw errorFor(reasonCodes.reservationIdCollision);
        const record = {
          type: 'reservation', id, attempt, kind, requestDigest: hash,
          cost: Number(needed), expiresAt: Date.now() + permitLifetimeMs,
        };
        // D14 shares one balance across title and main attempts. Ambiguous sends stay charged.
        appendRecord(record);
        return { ok: true, permit: `${id}.${authenticate(record).toString('hex')}` };
      });
    },
    consume(request) {
      return transact(({ reservations, consumed }) => {
        if (!isRecord(request)) return reject(reasonCodes.permitInvalid);
        const { permit, now, bodyBytes } = request;
        const parts = typeof permit === 'string' && /^([0-9a-f]{32})\.([0-9a-f]{64})$/u.exec(permit);
        if (!parts || !positiveInteger(now)) return reject(reasonCodes.permitInvalid);
        const [, id, hmac] = parts;
        const reservation = reservations.get(id);
        if (!reservation) return reject(reasonCodes.permitUnknown);
        if (!timingSafeEqual(authenticate(reservation), Buffer.from(hmac, 'hex'))) {
          return reject(reasonCodes.permitInvalid);
        }
        if (consumed.has(id)) return reject(reasonCodes.permitReplayed);
        if (now >= reservation.expiresAt) return reject(reasonCodes.permitExpired);
        const hash = requestDigest(request, bodyBytes instanceof Uint8Array ? bodyBytes : null);
        if (hash !== reservation.requestDigest) return reject(reasonCodes.requestMismatch);
        // The arbiter makes the synced append the commit point, before the proxy can forward.
        appendRecord({ type: 'consumption', id, consumedAt: now });
        return { ok: true };
      });
    },
    summary() {
      const result = transact(({ reservations, consumed, cost }) => ({
        requestsReserved: reservations.size, requestsConsumed: consumed.size, costReservedMicros: cost,
      }));
      if (result.ok === false) throw errorFor(result.reason);
      return result;
    },
  });
}
