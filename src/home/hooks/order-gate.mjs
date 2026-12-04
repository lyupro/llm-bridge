#!/usr/bin/env node
/**
 * Adapts the shared dispatcher order checks to Claude Code's PreToolUse hook.
 *
 * Input is Claude Code's hook JSON on stdin. The last payload is retained for diagnostics so a
 * future host schema change can be inspected instead of guessed at. Any uncertain shape passes
 * silently because a diagnostic guard must never break an unrelated tool call.
 */
import fs from 'node:fs';
import { AGENTS } from '../lib/agents.mjs';
import { dispatcherPresence, sessionAgentTypes } from '../lib/agent-listing.mjs';
import { BRAND_HOME, BRAND_STATE_DIR } from '../lib/brand-home.mjs';
import { modelLatch, readDispatcherModel } from '../lib/dispatcher-model.mjs';
import { readDispatcherPin } from '../lib/dispatcher-pin.mjs';
import { recordHookDiagnostic } from '../lib/hook-diagnostics.mjs';
import { transcriptHostVersion } from '../lib/host-version.mjs';
import { parseDispatcherCall, renderCallRefusal } from '../lib/dispatcher-call.mjs';
import { evaluateOrder } from '../lib/order-evaluation.mjs';
import { SUBAGENT_TOOLS } from '../lib/hook-definitions.mjs';
import { withActionRow } from '../lib/runner/args.mjs';
import { envModelProblem } from '../lib/subagent-model-env.mjs';
import { orderRuleMessage } from '../lib/order-rules.mjs';
import { orderDiagnosticMessage } from '../lib/order-diagnostics.mjs';
import { checkOutgoingRefusal } from '../lib/order-text-record.mjs';

const GUARDED = new Set(Object.keys(AGENTS));
/**
 * Both spellings of the subagent-launching tool, from the same list the installer builds its
 * matcher from. Recognising only the name this host happens to use would make the gate silent
 * on every other host, and a gate that is silent for an unknown reason is worse than none.
 */
const SUBAGENT_TOOL_NAMES = new Set(SUBAGENT_TOOLS);

let systemMessage;
const pass = () => {
  if (systemMessage) {
    checkOutgoingRefusal(systemMessage, 'system-message');
    process.stdout.write(JSON.stringify({ systemMessage }));
  }
  process.exit(0);
};
const deny = (reason, how) => {
  if (typeof how !== 'object' || how === null || how.action === undefined) {
    throw new Error(orderDiagnosticMessage('next-action-variant-required'));
  }
  const text = withActionRow(reason, how.action);
  checkOutgoingRefusal(text, 'deny');
  emitDenial(text);
};
const emitDenial = (reason) => {
  if (systemMessage) checkOutgoingRefusal(systemMessage, 'system-message');
  process.stdout.write(JSON.stringify({
    ...(systemMessage ? { systemMessage } : {}),
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }));
  process.exit(0);
};

let input;
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch {
  pass();
}

recordHookDiagnostic('order-gate', input);

if (!input || typeof input !== 'object' || Array.isArray(input)) pass();
if (!SUBAGENT_TOOL_NAMES.has(input.tool_name)) pass();

const toolInput = input.tool_input;
if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) pass();
if (!GUARDED.has(toolInput.subagent_type)) pass();

const agentType = toolInput.subagent_type;
// OW-071, 2026-10-21: refuse before other checks or grants can send an unloaded dispatcher to fallback.
if (typeof input.session_id === 'string' && input.session_id.trim()
  && typeof input.transcript_path === 'string' && input.transcript_path.trim()) {
  let listing;
  let presence;
  try {
    listing = sessionAgentTypes({ transcriptPath: input.transcript_path, sessionId: input.session_id });
    presence = dispatcherPresence(listing, agentType);
  } catch {
    presence = 'unknown';
  }
  if (presence === 'absent') {
    deny(orderDiagnosticMessage('dispatcher-not-loaded', {
      agentType, observedAt: listing.observedAt, records: listing.records,
    }), { action: 'restart-window' });
  }
}

// Plan_67 D6: one installed model contract; refuse even matching aliases before prompt exits.
if (Object.hasOwn(toolInput, 'model')) {
  deny([orderRuleMessage('agent-call-model', { agentType }),
    orderDiagnosticMessage('run-not-created')].join(' '), { action: 'usage' });
}
let problem;
try {
  const hostVersion = await transcriptHostVersion(input.transcript_path).catch(() => null);
  const pin = readDispatcherPin({ brandRoot: BRAND_HOME.root, agentType });
  problem = envModelProblem({ env: process.env, hostVersion, pinFamily: pin.family });
} catch {
  // D6 (b): uncertain host/env evidence is diagnostic only; the stop observer still checks it.
}
if (problem) deny(problem, { action: 'usage' });
try {
  const latch = modelLatch({ ledger: readDispatcherModel({ stateDir: BRAND_STATE_DIR }), agentType });
  if (latch.active) {
    const { data, at } = latch.violation;
    systemMessage = orderDiagnosticMessage('dispatcher-model-latch', {
      agentType, models: data.parsed.join(', '), pinFamily: data.pinFamily, hostVersion: data.hostVersion, at,
    });
  }
} catch {
  // D4 (a): a corrupt ledger must not turn a diagnostic warning into a refusal.
}
if (typeof toolInput.prompt !== 'string') pass();

/**
 * Plan_62 D7: with agent teams enabled, a registered dispatcher launched with `name` or `team_name`
 * starts as a teammate — its `agent_type` becomes the teammate's name and it answers through
 * SendMessage (live probe 2026-09-24, `docs/plans/Plan_62-probe/journal-run1.jsonl`), so the dispatcher
 * gate never recognises it and every prohibition falls back to prompt text. Refused before it starts.
 */
const teammateField = ['name', 'team_name']
  .find((key) => typeof toolInput[key] === 'string' && toolInput[key].trim());
if (teammateField) {
  deny(orderRuleMessage('agent-call-teammate', { field: teammateField, agentType: toolInput.subagent_type }), { action: 'usage' });
}

// Plan_76 D1: exact registry labels prevent the scope-new and repository-prose incident of 2026-10-04.
const call = parseDispatcherCall(toolInput.subagent_type, toolInput.prompt);
if (call.problems.length) deny(renderCallRefusal(toolInput.subagent_type, call.problems), { action: 'usage' });

const evaluation = evaluateOrder({ agent: agentType, taskFilePath: call.inputs.get('task file') });
if (!evaluation.ok) emitDenial(evaluation.text);
// The runner issues its own refusal for malformed Questions or Verify sections.
pass();
