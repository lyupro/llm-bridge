/** Classifies Anthropic Messages requests against the OpenCode spend probe case policy. */
import { createHash } from 'node:crypto';

export const casePolicyReasons = Object.freeze([
  'policy-manifest-mismatch',
  'method-invalid',
  'target-invalid',
  'body-invalid',
  'model-invalid',
  'variant-invalid',
  'title-tools',
  'title-continuation',
  'tools-invalid',
  'continuation-invalid',
]);

const policyFields = ['manifestDigest', 'model', 'thinking', 'effort', 'toolName', 'titlePrefix'];
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const nonemptyString = (value) => typeof value === 'string' && value.length > 0;
const reject = (reason) => Object.freeze({ ok: false, reason });
const accept = (kind) => Object.freeze({ ok: true, kind });
const blocksOf = (content) => Array.isArray(content) ? content : [];

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function canonicalThinking(thinking) {
  if (thinking === null) return null;
  if (!isRecord(thinking) || !Object.hasOwn(thinking, 'type') || typeof thinking.type !== 'string') {
    throw new TypeError('Invalid policy thinking type');
  }
  const hasBudget = Object.hasOwn(thinking, 'budget_tokens');
  if (Reflect.ownKeys(thinking).length !== (hasBudget ? 2 : 1)) {
    throw new TypeError('Invalid policy thinking fields');
  }
  const canonical = { type: thinking.type };
  if (hasBudget) {
    const budget = thinking.budget_tokens;
    if (!Number.isSafeInteger(budget) || budget <= 0) throw new TypeError('Invalid policy thinking budget');
    canonical.budget_tokens = budget;
  }
  return Object.freeze(canonical);
}

export function createCasePolicy(input) {
  if (!isRecord(input) || Reflect.ownKeys(input).length !== policyFields.length ||
      !policyFields.every((field) => Object.hasOwn(input, field))) {
    throw new TypeError('Invalid case policy fields');
  }
  const { manifestDigest, model, thinking, effort, toolName, titlePrefix } = input;
  if (typeof manifestDigest !== 'string' || !/^[0-9a-f]{64}$/iu.test(manifestDigest)) {
    throw new TypeError('Invalid policy manifest digest');
  }
  if (![model, toolName, titlePrefix].every(nonemptyString) || (effort !== null && !nonemptyString(effort))) {
    throw new TypeError('Invalid case policy string fields');
  }
  const canonical = { manifestDigest, model, thinking: canonicalThinking(thinking), effort, toolName, titlePrefix };
  const digest = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  return Object.freeze({ ...canonical, digest });
}

function requestBody(bytes) {
  if (!Buffer.isBuffer(bytes)) return null;
  let source;
  let body;
  try {
    source = utf8.decode(bytes);
    body = JSON.parse(source);
  } catch {
    return null;
  }
  if (!isRecord(body) || body.stream !== true) return null;

  // D14's ledger rejects repeated billing keys because parsers can disagree on which value to use.
  const seen = new Set();
  let depth = 0;
  for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?|[{}\[\]]/gsu)) {
    if (token === '{' || token === '[') depth += 1;
    if (token === '}' || token === ']') depth -= 1;
    if (depth !== 1 || !token.endsWith(':')) continue;
    const key = JSON.parse(token.slice(0, -1));
    if (key !== 'model' && key !== 'max_tokens') continue;
    if (seen.has(key)) return null;
    seen.add(key);
  }
  return body;
}

function matchesVariant(body, policy) {
  const effort = body.output_config?.effort;
  if (effort !== (policy.effort === null ? undefined : policy.effort)) return false;
  if (policy.thinking === null) return !Object.hasOwn(body, 'thinking');
  const fields = Object.keys(policy.thinking);
  return isRecord(body.thinking) && Object.keys(body.thinking).length === fields.length &&
    fields.every((field) => Object.hasOwn(body.thinking, field) && body.thinking[field] === policy.thinking[field]);
}

function isTitlePrompt(system, prefix) {
  // Match the Scout Q4 witness's title marker for strings and individual text blocks.
  const startsWithPrefix = (text) => typeof text === 'string' && text.startsWith(prefix);
  return startsWithPrefix(system) || blocksOf(system).some(
    (block) => block?.type === 'text' && startsWithPrefix(block.text),
  );
}

function* requestBlocks(system, messages) {
  const pending = [system, ...messages.map((message) => message?.content)];
  while (pending.length > 0) {
    for (const block of blocksOf(pending.pop())) {
      yield block;
      if (Array.isArray(block?.content)) pending.push(block.content);
    }
  }
}

function judgeTitle(body, messages) {
  if (Object.hasOwn(body, 'tools') && (!Array.isArray(body.tools) || body.tools.length !== 0)) {
    return reject('title-tools');
  }
  for (const block of requestBlocks(body.system, messages)) {
    if (block?.type === 'tool_use' || block?.type === 'tool_result') return reject('title-continuation');
  }
  return accept('title');
}

function matchesContinuation(messages, result, state) {
  const userIndex = messages.findLastIndex((message) => message?.role === 'user');
  const previous = messages[userIndex - 1];
  const id = result.tool_use_id;
  // D15 requires proof from runner state as well as a matching pair in the request history.
  return previous?.role === 'assistant' && blocksOf(messages[userIndex].content).includes(result) &&
    nonemptyString(id) && Array.isArray(state?.issuedToolUseIds) && state.issuedToolUseIds.includes(id) &&
    blocksOf(previous.content).some((block) => block?.type === 'tool_use' && block.id === id);
}

export function judgeRequest(policy, manifest, request, state) {
  if (policy.manifestDigest !== manifest.digest) return reject('policy-manifest-mismatch');
  if (request.method !== 'POST') return reject('method-invalid');
  if (typeof request.target !== 'string' || request.target.split('?', 1)[0] !== '/v1/messages') {
    return reject('target-invalid');
  }
  const body = requestBody(request.bodyBytes);
  if (!body) return reject('body-invalid');
  if (body.model !== policy.model) return reject('model-invalid');
  if (!matchesVariant(body, policy)) return reject('variant-invalid');

  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (isTitlePrompt(body.system, policy.titlePrefix)) return judgeTitle(body, messages);
  if (!Array.isArray(body.tools) || body.tools.length !== 1 || body.tools[0]?.name !== policy.toolName) {
    return reject('tools-invalid');
  }

  let result;
  for (const block of requestBlocks(body.system, messages)) {
    if (block?.type !== 'tool_result') continue;
    if (result) return reject('continuation-invalid');
    result = block;
  }
  if (!result) return accept('tool-turn');
  return matchesContinuation(messages, result, state) ? accept('continuation') : reject('continuation-invalid');
}
