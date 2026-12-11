/** Decodes outbound Codex Responses requests for exact comparison with Plan_85 Git-read witness evidence. */
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib';

// One cap for the wire body and its decompressed form; the loopback observer imports it.
export const MAX_BODY_BYTES = 64 * 1024 * 1024;
const DECOMPRESSORS = new Map([
  ['gzip', gunzipSync],
  ['deflate', inflateSync],
  ['br', brotliDecompressSync],
  ['zstd', zstdDecompressSync],
]);

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function decodeRequestBody(bytes, contentEncoding) {
  if (contentEncoding != null && typeof contentEncoding !== 'string') {
    return { ok: false, reason: 'encoding-unsupported' };
  }
  const encoding = contentEncoding?.trim().toLowerCase() || 'identity';
  const decompress = DECOMPRESSORS.get(encoding);
  if (encoding !== 'identity' && !decompress) return { ok: false, reason: 'encoding-unsupported' };
  if (bytes.byteLength > MAX_BODY_BYTES) return { ok: false, reason: 'body-too-large' };

  if (decompress) {
    try {
      // Bound the expansion before zlib assembles the decompressed body.
      bytes = decompress(bytes, { maxOutputLength: MAX_BODY_BYTES });
    } catch (error) {
      const reason = error.code === 'ERR_BUFFER_TOO_LARGE' ? 'body-too-large' : 'decode-failed';
      return { ok: false, reason };
    }
  }

  let text;
  try {
    // Replacement characters could hide a byte change, so reject malformed UTF-8.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: false, reason: 'utf8-invalid' };
  }
  try {
    return { ok: true, json: JSON.parse(text) };
  } catch {
    return { ok: false, reason: 'json-invalid' };
  }
}

export function toolOutputsFromRequest(json) {
  if (!Array.isArray(json?.input)) return { ok: false, reason: 'input-missing' };
  const items = [];
  const callIds = new Set();
  for (const entry of json.input) {
    if (entry?.type !== 'function_call_output') continue;
    const { call_id: callId, output } = entry;
    if (typeof callId !== 'string' || callId.length === 0) return { ok: false, reason: 'call-id-invalid' };
    if (callIds.has(callId)) return { ok: false, reason: 'call-id-duplicate' };
    callIds.add(callId);

    if (typeof output === 'string') {
      items.push({ callId, shape: 'string', bytes: Buffer.from(output, 'utf8') });
    } else if (Array.isArray(output) && output.every((part) =>
      (part?.type === 'input_text' || part?.type === 'output_text') && typeof part.text === 'string'
    )) {
      const text = output.map((part) => part.text).join('');
      items.push({ callId, shape: 'parts', bytes: Buffer.from(text, 'utf8') });
    } else {
      items.push({ callId, shape: 'unsupported', bytes: undefined });
    }
  }
  const previousResponseId = Object.hasOwn(json, 'previous_response_id') && json.previous_response_id != null;
  return { ok: true, previousResponseId, items };
}

export function compareToolOutput(item, expected) {
  if (item.shape === 'unsupported') return { match: false, reason: 'shape-unsupported' };
  if (item.bytes.length !== expected.bytes) return { match: false, reason: 'length-mismatch' };
  if (sha256(item.bytes) !== expected.sha256) return { match: false, reason: 'digest-mismatch' };
  return { match: true, reason: 'match' };
}

export function observationSummary(item) {
  // An unsupported shape has no bytes: an empty-output digest here would equal the
  // witness of a genuine empty git-read result and let a summary-level compare pass.
  if (item.bytes === undefined) return { shape: item.shape, bytes: null, sha256: null };
  return { shape: item.shape, bytes: item.bytes.length, sha256: sha256(item.bytes) };
}
