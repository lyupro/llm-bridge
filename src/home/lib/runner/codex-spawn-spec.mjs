/** Spells the Codex command line for the host. */
import path from 'node:path';

/**
 * An argument cmd.exe cannot be handed safely, or undefined. `%` is fatal because cmd
 * expands variables even inside quotes. The launcher asks first, so the refusal costs
 * nothing; the worker asks again on its own copy, because a process whose stderr goes
 * nowhere must not be the one to discover this.
 */
export const unsafeForCmd = (args, executable = 'codex') =>
  [executable, ...args].find((a) => a.includes('%') || a.includes('"'));

// Plan_57: preflight and paid runs must use the same Windows quoting and npm shim path.
export function codexSpawnSpec(args, platform = process.platform, executable) {
  const windows = platform === 'win32';
  const pinned = arguments.length >= 3;
  if (pinned) {
    // The file was resolved on this host, so absoluteness is judged by this host's rules, not by the
    // platform the command line is spelled for (a test may spell for darwin on Windows).
    // OW-134b3 D3: a root-relative Windows path still depends on the current drive.
    if (typeof executable !== 'string' || !path.isAbsolute(executable) ||
        (windows && path.win32.parse(executable).root.length === 1)) {
      throw new TypeError('Codex executable must be an absolute path');
    }
    if (windows && unsafeForCmd([], executable)) {
      throw new TypeError(`Codex executable unsafe for cmd.exe (contains % or "): ${executable}`);
    }
  }
  if (!windows) return { command: executable ?? 'codex', args, options: {} };
  const command = pinned ? `"${executable}"` : 'codex';
  const quotedArgs = [...args].map((a) => (/[\s&|<>^]/.test(a) ? `"${a}"` : a));
  const cmdline = [command, ...quotedArgs].join(' ');
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${cmdline}"`],
    options: { windowsVerbatimArguments: true, windowsHide: true },
  };
}
