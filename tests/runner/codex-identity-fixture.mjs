/** Resolves the fake Codex already on the test's PATH. */
import { resolveCommandOnPath } from '../../src/home/lib/command-path.mjs';

export function fakeCodexIdentity(env = process.env) {
  const executable = resolveCommandOnPath('codex', env);
  if (!executable) throw new Error('Fake Codex executable could not be resolved on the test PATH');
  return { executable, version_line: 'fixture' };
}
