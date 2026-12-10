/** Writes allowlisted dispatch facts to the Plan_84 D15 evidence log. */
import { closeSync, constants, fsyncSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ledgerReasons } from './host-tool-opencode-spend-ledger.mjs';
import { casePolicyReasons } from './host-tool-opencode-spend-policy.mjs';

const digestPattern = /^[0-9a-f]{64}$/u;
const callIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const tokenPattern = /^[A-Za-z0-9._:@#/-]{1,128}$/u;
const kinds = ['title', 'tool-turn', 'continuation', null];
const reasons = new Set([...casePolicyReasons, ...ledgerReasons]);
const dispatchFields = [
  'type', 'callId', 'at', 'kind', 'model', 'thinking', 'effort', 'toolNames', 'toolUseId', 'outcome', 'reason',
];
const maxToolNames = 16;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const isToken = (value) => typeof value === 'string' && tokenPattern.test(value);
const tokenOrNull = (value) => isToken(value) ? value : null;
const blocksOf = (content) => Array.isArray(content) ? content : [];

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasFields(value, fields) {
  return isRecord(value) && Reflect.ownKeys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field));
}

function thinkingFacts(thinking) {
  if (!isRecord(thinking)) return null;
  const hasBudget = Object.hasOwn(thinking, 'budget_tokens');
  if (!hasFields(thinking, hasBudget ? ['type', 'budget_tokens'] : ['type'])) return null;
  const { type, budget_tokens: budget } = thinking;
  if (!isToken(type) || (hasBudget && !positiveInteger(budget))) return null;
  return hasBudget ? { type, budget_tokens: budget } : { type };
}

function dispatchRecord(row) {
  if (!hasFields(row, dispatchFields)) return null;
  const { type, callId, at, kind, model, thinking, effort, toolNames, toolUseId, outcome, reason } = row;
  if (type !== 'dispatch' || typeof callId !== 'string' || !callIdPattern.test(callId) || !positiveInteger(at) ||
      !kinds.includes(kind) || ![model, effort, toolUseId].every((value) => value === null || isToken(value))) {
    return null;
  }
  if (outcome === 'reserved' ? kind === null || reason !== null : outcome !== 'refused' || !reasons.has(reason)) {
    return null;
  }
  const variant = thinkingFacts(thinking);
  if (thinking !== null && variant === null) return null;
  if (!Array.isArray(toolNames)) return null;
  const toolCount = toolNames.length;
  if (toolCount > maxToolNames || Reflect.ownKeys(toolNames).length !== toolCount + 1) return null;

  // Serialize only the checked values so caller-owned objects cannot supply JSON through toJSON.
  const tools = [];
  for (let index = 0; index < toolCount; index += 1) {
    if (!Object.hasOwn(toolNames, index)) return null;
    const name = toolNames[index];
    if (!isToken(name)) return null;
    tools.push(name);
  }
  return { type, callId, at, kind, model, thinking: variant, effort, toolNames: tools, toolUseId, outcome, reason };
}

function writeRecord(file, flags, record) {
  const fd = openSync(file, flags, 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const invalidLine = (number) => new TypeError(`Invalid evidence log at line ${number}`);

function parseLine(line, number) {
  try {
    const record = JSON.parse(line);
    // A second occurrence of a key could hide unapproved content from JSON.parse.
    if (JSON.stringify(record) === line) return record;
  } catch {
    // Bad JSON and values the serializer cannot represent both invalidate this line.
  }
  throw invalidLine(number);
}

function readRows(file, expected) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const tail = lines.pop();
  const header = parseLine(lines[0], 1);
  if (!hasFields(header, Object.keys(expected)) || header.type !== expected.type ||
      header.manifestDigest !== expected.manifestDigest || header.policyDigest !== expected.policyDigest) {
    throw invalidLine(1);
  }
  const seen = new Set();
  const rows = [];
  for (let index = 1; index < lines.length; index += 1) {
    const record = dispatchRecord(parseLine(lines[index], index + 1));
    if (!record || seen.has(record.callId)) throw invalidLine(index + 1);
    seen.add(record.callId);
    rows.push(record);
  }
  if (tail !== '') throw invalidLine(lines.length + 1);
  return rows;
}

export function openEvidenceLog(file, { manifestDigest, policyDigest }) {
  if (![manifestDigest, policyDigest].every((digest) => typeof digest === 'string' && digestPattern.test(digest))) {
    throw new TypeError('Expected lowercase SHA-256 digests for evidence');
  }
  file = resolve(file);
  const header = { type: 'evidence', manifestDigest, policyDigest };
  try {
    writeRecord(file, 'wx', header);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    readRows(file, header);
  }

  // D15 assigns writes to one runner. Recheck disk so handles in that runner share the same history.
  const rows = () => readRows(file, header);
  return {
    append(row) {
      const record = dispatchRecord(row);
      if (!record) throw new TypeError('Invalid evidence dispatch');
      if (rows().some(({ callId }) => callId === record.callId)) throw new TypeError('Duplicate evidence callId');
      writeRecord(file, constants.O_WRONLY | constants.O_APPEND, record);
    },
    rows,
  };
}

function toolResultId(body) {
  const pending = [body.system, ...blocksOf(body.messages).map((message) => message?.content)];
  let result;
  while (pending.length > 0) {
    for (const block of blocksOf(pending.pop())) {
      if (block?.type === 'tool_result') {
        if (result) return null;
        result = block;
      }
      if (Array.isArray(block?.content)) pending.push(block.content);
    }
  }
  return tokenOrNull(result?.tool_use_id);
}

export function dispatchFacts(bodyBytes) {
  let body;
  try {
    if (Buffer.isBuffer(bodyBytes)) body = JSON.parse(utf8.decode(bodyBytes));
  } catch {
    // Invalid wire JSON carries no evidence facts.
  }
  if (!isRecord(body)) return { model: null, thinking: null, effort: null, toolNames: [], toolUseId: null };
  const toolNames = [];
  for (const tool of blocksOf(body.tools)) {
    const name = tokenOrNull(tool?.name);
    if (name !== null) toolNames.push(name);
    if (toolNames.length === maxToolNames) break;
  }
  return {
    model: tokenOrNull(body.model), thinking: thinkingFacts(body.thinking),
    effort: tokenOrNull(body.output_config?.effort), toolNames, toolUseId: toolResultId(body),
  };
}
