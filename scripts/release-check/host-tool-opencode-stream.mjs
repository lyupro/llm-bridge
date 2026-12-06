/** Reads OpenCode JSON lines offline for the Plan_84 D6 and D7 probe. */
export { buildRefusalInput, buildVerbatimInput } from './host-tool-claude-stream.mjs';

const probeTool = 'run';

export function parseOpenCodeStream(text) {
  const problems = [];
  const calls = new Map();
  let sessionId = null;
  let probeToolSeen = false;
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

    if (typeof event?.sessionID === 'string' && event.sessionID.length > 0) sessionId ??= event.sessionID;
    if (event?.type !== 'tool_use' || event.part?.tool !== probeTool) continue;
    probeToolSeen = true;
    const { id, state } = event.part;
    const terminal = state?.status === 'completed' || state?.status === 'error';
    if (typeof id !== 'string' || id.length === 0) {
      problems.push({ code: terminal ? 'invalid-tool-result-id' : 'invalid-tool-use-id', line });
      continue;
    }

    if (!calls.has(id)) calls.set(id, { firstLine: line, terminals: [] });
    if (terminal) calls.get(id).terminals.push({ state, line });
  }

  const pairs = [];
  for (const [id, { firstLine, terminals }] of calls) {
    if (terminals.length === 0) {
      problems.push({ code: 'missing-tool-result', id, line: firstLine });
      continue;
    }
    if (terminals.length > 1) {
      problems.push({ code: 'duplicate-tool-result', id, lines: terminals.map(({ line }) => line) });
      continue;
    }

    const { state, line } = terminals[0];
    const { status, input } = state;
    const isError = status === 'error';
    const resultText = isError ? state.error : state.output;
    if (typeof resultText !== 'string') {
      problems.push({ code: 'invalid-tool-result-content', id, line });
      continue;
    }
    pairs.push({ id, name: probeTool, status, input, resultText, isError });
  }

  return {
    // D7 establishes executable identity in the harness preflight because the stream carries no host version.
    version: null,
    sessionId,
    tools: null,
    // The stream shows tool activity without advertising an inventory.
    probeTools: probeToolSeen ? [probeTool] : [],
    pairs,
    problems,
  };
}
