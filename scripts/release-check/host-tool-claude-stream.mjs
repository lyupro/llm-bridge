/** Reads Claude Code stream-json offline for the Plan_84 D6 verbatim and refusal probes. */
import { Buffer } from 'node:buffer';

const isProbeTool = (name) => typeof name === 'string' && /^mcp__(?:.+_)?bridge__run$/.test(name);
const hasId = (id) => typeof id === 'string' && id.length > 0;

function recordBlock(byId, id, block, line) {
  if (!byId.has(id)) byId.set(id, []);
  byId.get(id).push({ block, line });
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.every((block) => block?.type === 'text' && typeof block.text === 'string')) {
    return content.map((block) => block.text).join('');
  }
  return null;
}

export function parseClaudeStream(text) {
  const problems = [];
  const calls = new Map();
  const results = new Map();
  let init = null;
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();

  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      problems.push({ code: 'invalid-json', line });
      continue;
    }

    if (event?.type === 'system' && event.subtype === 'init') init ??= event;
    const content = event?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (event.type === 'assistant' && block?.type === 'tool_use') {
        // Keep other calls too, since their results carry only the ID and would look orphaned.
        if (hasId(block.id)) recordBlock(calls, block.id, block, line);
        else if (isProbeTool(block.name)) problems.push({ code: 'invalid-tool-use-id', line });
      }
      if (event.type === 'user' && block?.type === 'tool_result') {
        if (hasId(block.tool_use_id)) recordBlock(results, block.tool_use_id, block, line);
        else problems.push({ code: 'invalid-tool-result-id', line });
      }
    }
  }

  for (const [id, entries] of results) {
    if (!calls.has(id)) {
      for (const { line } of entries) problems.push({ code: 'orphan-tool-result', id, line });
    }
    if (entries.length > 1) {
      problems.push({ code: 'duplicate-tool-result', id, lines: entries.map(({ line }) => line) });
    }
  }

  const pairs = [];
  for (const [id, entries] of calls) {
    const probe = entries.find(({ block }) => isProbeTool(block.name));
    if (!probe) continue;
    const matches = results.get(id);
    if (entries.length > 1) {
      problems.push({ code: 'duplicate-tool-use', id, lines: entries.map(({ line }) => line) });
    }
    if (!matches) problems.push({ code: 'missing-tool-result', id, line: probe.line });
    if (entries.length !== 1 || matches?.length !== 1) continue;

    const { block, line } = matches[0];
    const text = resultText(block.content);
    if (text === null) {
      problems.push({ code: 'invalid-tool-result-content', id, line });
      continue;
    }
    const { name, input } = probe.block;
    pairs.push({ id, name, input, resultText: text, isError: block.is_error === true });
  }

  const tools = Array.isArray(init?.tools) ? init.tools : null;
  return {
    version: init?.claude_code_version ?? null,
    sessionId: init?.session_id ?? null,
    tools,
    probeTools: tools?.filter(isProbeTool) ?? [],
    pairs,
    problems,
  };
}

export function buildVerbatimInput(pair, { expected }) {
  if (Buffer.isBuffer(expected)) {
    const decoded = expected.toString('utf8');
    // D6 requires exact stdout, so only pass a string to the judge if decoding preserved every byte.
    if (Buffer.from(decoded, 'utf8').equals(expected)) expected = decoded;
  }
  return { expected, toolResult: pair?.resultText };
}

export function buildRefusalInput(pair, { refusalMarker, launchAttempts, runFoldersBefore, runFoldersAfter, runsRootUnchanged }) {
  return { toolResult: pair?.resultText, refusalMarker, launchAttempts, runFoldersBefore, runFoldersAfter, runsRootUnchanged };
}
