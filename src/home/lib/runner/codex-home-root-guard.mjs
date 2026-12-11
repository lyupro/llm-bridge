/** Refuses Windows builds with verified Codex home-root write exclusions. */
import os from 'node:os';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { sandboxModeFor } from './codex-args.mjs';
import { PROBE_TIMEOUT_MS } from './codex-availability.mjs';
import { codexSpawnSpec, spawnCaptured } from './codex-cmd.mjs';
import { codexEnv } from './codex-env.mjs';
import { lookupRelease } from './codex-home-root-refusal-releases.mjs';
import { codexHomeRootIdentity } from './codex-home-root.mjs';
import { platformSandboxArgs } from './sandbox-flags.mjs';

export async function codexHomeRootRefusal({
  agent, repoRoot, codex, platform = process.platform, env = process.env, homedir = os.homedir,
  run = spawnCaptured, lookup = lookupRelease,
}) {
  if (typeof codex?.executable !== 'string' || codex.executable.length === 0) {
    throw new TypeError('codexHomeRootRefusal requires the Codex identity from the availability check');
  }
  if (agent !== 'codex-build' || platform !== 'win32') return null;
  // Plan_86 D3 uses the worker's policy so a change in its sandbox also changes eligibility.
  if (sandboxModeFor(agent) !== 'workspace-write') return null;
  const windowsFlags = platformSandboxArgs(platform);
  const backendKey = 'windows.sandbox=';
  const backend = windowsFlags.findLast((flag, index) =>
    windowsFlags[index - 1] === '-c' && flag.startsWith(backendKey));
  if (backend?.slice(backendKey.length) !== 'elevated') return null;

  const childEnv = codexEnv(env);
  const homeKeys = Object.keys(childEnv).filter((key) => key.toUpperCase() === 'CODEX_HOME');
  // Plan_86 D3 leaves alternate spellings to the normal launch because Windows folds names
  // while S1 reads the canonical property of the unchanged child environment.
  if (homeKeys.length > 1 || (homeKeys.length === 1 && homeKeys[0] !== 'CODEX_HOME')) return null;

  let identity;
  let observed;
  try {
    const home = homedir();
    if (!childEnv.CODEX_HOME && !home) return null;
    identity = codexHomeRootIdentity({ repoRoot, childCwd: repoRoot, env: childEnv, homedir: home });
    if (identity.outcome !== 'match') return null;

    // Plan_86 D3 observes the CLI in the worker context because readiness uses its own cwd and env.
    const spec = codexSpawnSpec(['--version'], platform, codex.executable);
    const result = await run(spec.command, spec.args, {
      ...spec.options, cwd: repoRoot, env: childEnv, timeout: PROBE_TIMEOUT_MS, encoding: 'utf8',
    });
    if (result.status !== 0 || result.error || result.signal) return null;
    observed = await lookup({ stdout: result.stdout });
  } catch {
    // Plan_86 D3 requires conclusive identity and release evidence for a refusal.
    return null;
  }
  if (observed?.state !== 'listed') return null;
  return {
    text: orderDiagnosticMessage('codex-home-root-refusal', {
      repoRoot: identity.repoRoot,
      codexHome: identity.codexHome,
      versionLine: observed.release.versionLine,
    }),
  };
}
