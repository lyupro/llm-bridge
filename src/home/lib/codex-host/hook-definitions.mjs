// Plan_85 A2c1b keeps Codex hooks separate so Claude's installer, doctor, and recognizer ignore them.
export const CODEX_HOOK_DEFINITIONS = Object.freeze([
  Object.freeze({ name: 'codex-pre-tool-use', event: 'PreToolUse', matcher: '^Bash$', file: 'codex-pre-tool-use.mjs' }),
]);
