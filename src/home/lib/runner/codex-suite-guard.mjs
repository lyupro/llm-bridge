/** Refuses test-suite Codex launches that resolve outside the fixture roots. */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { resolveCommandOnPath } from '../command-path.mjs';

export class CodexSuiteGuardError extends Error {}

function isWithin(candidate, root) {
  const canonicalRoot = canonicalPath(root);
  if (!canonicalRoot) return false;
  const relative = path.relative(canonicalRoot, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function canonicalPath(file) {
  if (!file || !path.isAbsolute(file)) return null;
  try {
    return realpathSync(file);
  } catch {
    return null;
  }
}

// OW-134a D1: a test spawning an absolute path directly or a different cmd.exe lookup bypasses this check.
export function assertSuiteCodex(env = process.env) {
  const suite = process.env.LLM_BRIDGE_TEST_CODEX_SHIM === undefined ? env : process.env;
  const shim = suite.LLM_BRIDGE_TEST_CODEX_SHIM;
  if (shim === undefined) return env;

  const resolved = resolveCommandOnPath('codex', env);
  const candidate = canonicalPath(resolved);
  if (candidate && (isWithin(candidate, shim) || isWithin(candidate, suite.LLM_BRIDGE_TEST_TMP))) return env;
  throw new CodexSuiteGuardError(
    `codex-suite-guard: refusing to start codex (${resolved ?? 'not found on PATH'}). Install a test fake under LLM_BRIDGE_TEST_TMP.`,
  );
}

// Recognizes a bare `codex` or the one proven `cmd.exe /d /s /c "codex …"` spelling of a captured spawn.
export function assertSuiteCodexSpawn(command, args, options = {}) {
  const windowsCodex = options.windowsVerbatimArguments && args?.[2] === '/c' && /^"codex(?: |")/.test(args[3]);
  if (command === 'codex' || windowsCodex) assertSuiteCodex(options.env);
}
