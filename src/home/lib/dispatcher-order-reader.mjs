/**
 * Finds a dispatcher's order as the first conversation message of its host transcript, reading a bounded prefix.
 *
 * OW-136, 2026-12-15: Claude Code 2.1.347 sometimes writes service records (an `attachment` of type
 * `queued_command`, a meta `user` reminder) before the order, so "the first line" refused every delegated run.
 * The rule names no service type, count or `parentUuid`: a record that is neither `user` nor `assistant`, and a
 * `user` record flagged `isMeta`, is not a message; the first message that remains is the order or its absence.
 * Text of a skipped record is never read, so an attachment cannot become an order. Work done depends only on how
 * far the order sits from the top (hot-path rule of 2026-12-10), never on records written after it.
 */
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { parseJsonText } from './json-file.mjs';

export const READ_CHUNK_BYTES = 65536;
export const READ_CAP_BYTES = 1048576;
const MAX_REPORTED_TYPES = 8;
const MAX_TYPE_LENGTH = 40;
const HOST_VERSION = /^\d+\.\d+\.\d+/;

// Same recognition as dispatcher-stop.mjs: an assistant is told by its type or by message.role.
function isAssistant(record) {
  return record?.type === 'assistant' || record?.message?.role === 'assistant';
}

function userText(record) {
  const content = record.message?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n')
      : '';
  return typeof text === 'string' && text.length > 0 ? text : null;
}

// Types only, never text: the host controls these strings, so they are cut and stripped before they are quoted.
function typeLabel(record, meta) {
  const raw = typeof record?.type === 'string' ? record.type : 'unknown';
  const clean = raw.replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, MAX_TYPE_LENGTH) || 'unknown';
  return meta ? `${clean}:meta` : clean;
}

function failure(skipped, hostVersion) {
  const shown = skipped.slice(0, MAX_REPORTED_TYPES);
  if (skipped.length > shown.length) shown.push(`+${skipped.length - shown.length} more`);
  return { text: null, skippedTypes: shown, hostVersion };
}

/** Reads the order text from the first conversation message; null text fails closed with what was skipped. */
export function readTranscriptOrder(transcriptPath, { chunkBytes = READ_CHUNK_BYTES, capBytes = READ_CAP_BYTES } = {}) {
  const skipped = [];
  let hostVersion = null;
  let descriptor;
  try {
    descriptor = fs.openSync(transcriptPath, 'r');
  } catch {
    return failure(skipped, hostVersion);
  }
  // Returns the decision for one complete line, or undefined to keep walking.
  const decide = (line) => {
    const raw = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (!raw.trim()) return undefined;
    let record;
    try {
      record = parseJsonText(transcriptPath, raw);
    } catch {
      return failure(skipped, hostVersion);
    }
    if (hostVersion === null && typeof record?.version === 'string' && HOST_VERSION.test(record.version)) {
      hostVersion = record.version;
    }
    if (isAssistant(record)) return failure(skipped, hostVersion);
    const isUser = record?.type === 'user';
    if (!isUser || record.isMeta === true) {
      skipped.push(typeLabel(record, isUser));
      return undefined;
    }
    const text = userText(record);
    return text === null ? failure(skipped, hostVersion) : { text, skippedTypes: skipped.slice(0, MAX_REPORTED_TYPES), hostVersion };
  };
  try {
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.alloc(chunkBytes);
    let pending = '';
    let total = 0;
    while (total < capBytes) {
      const read = fs.readSync(descriptor, buffer, 0, Math.min(chunkBytes, capBytes - total), null);
      if (read === 0) break;
      total += read;
      pending += decoder.write(buffer.subarray(0, read));
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        const decision = decide(pending.slice(0, newline));
        if (decision) return decision;
        pending = pending.slice(newline + 1);
        newline = pending.indexOf('\n');
      }
    }
    // The host appends asynchronously: an unterminated last line counts only when it already parses whole.
    // At the cap the tail is by definition unfinished, so it never counts.
    if (total < capBytes) {
      const decision = decide(pending + decoder.end());
      if (decision) return decision;
    }
  } catch {
    return failure(skipped, hostVersion);
  } finally {
    try {
      fs.closeSync(descriptor);
    } catch {}
  }
  return failure(skipped, hostVersion);
}
