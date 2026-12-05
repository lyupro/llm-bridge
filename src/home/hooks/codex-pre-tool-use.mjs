#!/usr/bin/env node
/** Checks exact Codex bridge orders and denies launches until Plan_85 A2c1c4 adds admission. */
import fs from 'node:fs';
import { checkCodexOrder } from '../lib/codex-host/order-check.mjs';
import { classifyShellCall } from '../lib/codex-host/shell-call.mjs';
import { withActionRow } from '../lib/runner/args.mjs';

const BRIDGE_OTHER_REASONS = {
  compound: 'The bridge call is part of a compound shell command.',
  expansion: 'The bridge call uses shell expansion or invalid quoting.',
  redirection: 'The bridge call uses shell redirection.',
  wrapper: 'The bridge call goes through another executable.',
  'run-admitted': 'The bridge call uses the internal run-admitted subcommand.',
  'not-run': 'The bridge call does not use the run subcommand.',
  'extra-arguments': 'The bridge call uses extra arguments or an unsupported argument layout.',
  'bad-agent': 'The bridge call does not name a Codex role.',
  'relative-task-file': 'The bridge call needs an absolute task-file path.',
};

let permissionDecisionReason;
try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (typeof input?.tool_name === 'string' && input.tool_name !== 'Bash') process.exit(0);

  const command = input?.tool_input?.command;
  if (typeof command !== 'string') {
    permissionDecisionReason = withActionRow('Codex PreToolUse requires a string tool_input.command.', 'runner-fault');
  } else if (input.tool_name !== 'Bash') {
    permissionDecisionReason = withActionRow('Codex PreToolUse requires a string tool_name.', 'runner-fault');
  } else {
    const call = classifyShellCall(command);
    if (call.kind === 'unrelated') process.exit(0);
    if (call.kind === 'bridge-other') {
      const reason = BRIDGE_OTHER_REASONS[call.reason] ?? 'The bridge call uses an unsupported shell form.';
      permissionDecisionReason = withActionRow(`${reason}\nThe one accepted form is llm-bridge run --agent `
        + '<codex-role> --task-file <absolute path> as a single command with nothing before or after it.', 'usage');
    } else if (call.kind === 'bridge-run') {
      const { refusal } = await checkCodexOrder({
        agent: call.agent, taskFile: call.taskFile, cwd: input.cwd, now: Date.now(), platform: process.platform,
      });
      if (refusal) {
        permissionDecisionReason = refusal.action === null ? refusal.text : withActionRow(refusal.text, refusal.action);
      } else {
        permissionDecisionReason = withActionRow(
          'Bridge launches from a Codex window are not enabled until Plan_85 A2c1c4.', 'runner-fault');
      }
    } else {
      throw new Error(`Unknown shell call classification: ${call.kind}`);
    }
  }
} catch (error) {
  permissionDecisionReason = error instanceof SyntaxError
    ? withActionRow('Codex PreToolUse received invalid JSON.', 'runner-fault')
    : withActionRow(`Codex PreToolUse could not check the command: ${error?.message ?? String(error)}.`, 'runner-fault');
}

process.stdout.write(`${JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason,
  },
})}\n`);
