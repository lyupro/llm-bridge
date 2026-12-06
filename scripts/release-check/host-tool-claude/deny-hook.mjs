/** Denies the Plan_84 D6 probe before MCP dispatch and records the exact denied call. */
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PROBE_TOOL = 'mcp__plugin_llm-bridge-probe_bridge__run';
export const DENY_REASON = 'Plan_84 probe denied by PreToolUse.';
export const DENY_WITNESS_ENV = 'HOST_TOOL_PROBE_DENY_WITNESS';

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { hook_event_name, tool_name, tool_use_id } = JSON.parse(readFileSync(0, 'utf8'));
  if (hook_event_name === 'PreToolUse' && tool_name === PROBE_TOOL) {
    if (typeof tool_use_id !== 'string' || !tool_use_id) throw new Error('Missing probe tool_use_id.');
    appendFileSync(process.env[DENY_WITNESS_ENV], `${JSON.stringify({ tool_name, tool_use_id })}\n`, 'utf8');
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: DENY_REASON,
    } })}\n`);
  }
}
