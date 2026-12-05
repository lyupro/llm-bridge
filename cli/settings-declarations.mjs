/** Declares this package's active and retired entries for the host settings.json. */
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';
import { SHELL_TOOLS } from '../src/home/lib/hook-definitions.mjs';

const formsFor = (command) => [command, `${command}:*`];

function buildRules(commandTransform) {
  return Object.freeze(SHELL_TOOLS.flatMap((tool) => CLI_NAMES.flatMap((command) =>
    formsFor(commandTransform(command)).map((form) => `${tool}(${form})`))));
}

/**
 * The deny half subtracts `prune` from the allow half rather than guarding it: `Bash(llm-bridge:*)`
 * would otherwise hand out the deletion this package refuses to give an agent. Plan_56's
 * 2026-09-07 reconnaissance established deny, ask, allow ordering before PreToolUse hooks:
 * the narrow speed ask therefore wins over the broad allow, and no hook can waive it.
 */
export const PERMISSION_RULES = Object.freeze({
  allow: buildRules((command) => command),
  deny: buildRules((command) => `${command} prune`),
  ask: buildRules((command) => `${command} model speed`),
});

// OW-117 D1: the relative allow in user scope authorized any repository's bin/llm-bridge.mjs.
// Keep the historical pairs literal so a package layout change cannot change what gets retired.
export const RETIRED_PERMISSION_RULES = Object.freeze({
  version: 1,
  entries: Object.freeze([
    { list: 'allow', rule: 'Bash(node bin/llm-bridge.mjs)' },
    { list: 'allow', rule: 'Bash(node bin/llm-bridge.mjs:*)' },
    { list: 'allow', rule: 'PowerShell(node bin/llm-bridge.mjs)' },
    { list: 'allow', rule: 'PowerShell(node bin/llm-bridge.mjs:*)' },
    { list: 'deny', rule: 'Bash(node bin/llm-bridge.mjs prune)' },
    { list: 'deny', rule: 'Bash(node bin/llm-bridge.mjs prune:*)' },
    { list: 'deny', rule: 'PowerShell(node bin/llm-bridge.mjs prune)' },
    { list: 'deny', rule: 'PowerShell(node bin/llm-bridge.mjs prune:*)' },
    { list: 'ask', rule: 'Bash(node bin/llm-bridge.mjs model speed)' },
    { list: 'ask', rule: 'Bash(node bin/llm-bridge.mjs model speed:*)' },
    { list: 'ask', rule: 'PowerShell(node bin/llm-bridge.mjs model speed)' },
    { list: 'ask', rule: 'PowerShell(node bin/llm-bridge.mjs model speed:*)' },
  ].map((entry) => Object.freeze(entry))),
});

export function declaredHook(command) {
  return { type: 'command', command, timeout: 10 };
}
