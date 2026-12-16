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

// OW-134a D1 covers pinned spawns through the shared helpers. A test calling spawn directly
// with an absolute path or a different cmd.exe lookup remains outside this check.
export function assertSuiteCodex(env = process.env, executable) {
  const suite = process.env.LLM_BRIDGE_TEST_CODEX_SHIM === undefined ? env : process.env;
  const shim = suite.LLM_BRIDGE_TEST_CODEX_SHIM;
  if (shim === undefined) return env;

  const resolved = executable ?? resolveCommandOnPath('codex', env);
  const candidate = canonicalPath(resolved);
  if (candidate && (isWithin(candidate, shim) || isWithin(candidate, suite.LLM_BRIDGE_TEST_TMP))) return env;
  throw new CodexSuiteGuardError(
    `codex-suite-guard: refusing to start codex (${resolved ?? 'not found on PATH'}). Install a test fake under LLM_BRIDGE_TEST_TMP.`,
  );
}

// Recognizes the bare and pinned spellings produced by the shared command builder.
export function assertSuiteCodexSpawn(command, args, options = {}) {
  const cmdline = options.windowsVerbatimArguments && args?.[2] === '/c' ? args[3] : '';
  if (command === 'codex' || /^"codex(?: |")/.test(cmdline)) {
    assertSuiteCodex(options.env);
    return;
  }
  if (path.isAbsolute(command) && path.basename(command, path.extname(command)) === 'codex') {
    assertSuiteCodex(options.env, command);
    return;
  }
  const pinned = /^""([^"]+)"/.exec(cmdline)?.[1];
  if (pinned && path.win32.isAbsolute(pinned) && /^codex(?:\.(?:cmd|exe|ps1))?$/i.test(path.win32.basename(pinned))) {
    assertSuiteCodex(options.env, pinned);
  }
}
