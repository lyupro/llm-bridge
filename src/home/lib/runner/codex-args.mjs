/**
 * What a run asks Codex to do: the model, the reasoning depth and the flag set per agent.
 *
 * Split out of codex-cmd.mjs when that file outgrew the size limit; the seam is deliberate, not
 * arithmetic — starting a process and deciding what it is asked to do are different jobs, and
 * only this half needs to know the run's configuration.
 *
 * Sandboxes especially must not drift: codex-scout, codex-review, codex-advisor and
 * codex-arbiter (OW-097 D1) use explicit read-only sandboxes. Codex-build needs workspace-write
 * and must NOT get --ignore-user-config. The 2026-08-23 breakage stayed misdiagnosed as
 * "read-only is broken" because --ignore-user-config was mistaken for the sandbox guarantee.
 * It isolates the run from the operator's config. See sandbox-flags.mjs for what stops a run
 * from starting a process on Windows.
 */
import path from 'node:path';
import { agentRole } from '../agents.mjs';
import { CLEAN_ENV, RUN_ENV } from './run-env.mjs';
import { runSandboxArgs } from './sandbox-flags.mjs';

/**
 * Which model runs a role, and how deep it reasons.
 *
 * Three sources, in this order: what the dispatcher asked for this one task, the role's
 * configured profile, and finally a depth to fall back on. The order is the whole point —
 * pinning a model without its depth leaves every run at the fallback, which is how a role
 * configured for maximum reasoning would quietly keep working at the shallowest setting.
 */
const FALLBACK_EFFORT = 'medium';

/**
 * A run is one worker, not a team it recruits for itself.
 *
 * Codex can spawn subagents when a prompt asks it to, and their edits land in the same
 * worktree — so they arrive in the snapshot as the run's own work, outside the scope check
 * that grades it, on quota nobody budgeted. The prompts say not to; this is why they cannot.
 */
const NO_SUBAGENTS = ['-c', 'agents.enabled=false'];

// Plan_85 D47 keeps review evidence on the direct tool route. The TOML literal
// preserves the single quotes through cmd.exe and avoids its double-quote guard.
export function directToolArgs(agent) {
  return agent === 'codex-review' ? ['-c', "features.code_mode.direct_only_tool_namespaces=['functions']"] : [];
}

function recipientArgs(pins = []) {
  if (!Array.isArray(pins) || ![...pins].every((pin) => typeof pin === 'string' && pin.length > 0)) {
    throw new TypeError('Recipient pins must be an array of non-empty strings.');
  }
  return pins;
}

/**
 * Which model, depth and tier this run requests, and where each came from.
 *
 * The provenance is not decoration. A configured profile failed to reach any run for three
 * releases (2026-08-26) and nothing said so: the reply named no model, meta.json recorded none,
 * and a depth silently served by the fallback is indistinguishable from one the operator chose.
 * `model_source` and `speed_source` can be `config` or `codex default`; `effort_source` is
 * `request`, `config` or `fallback`, in the order the values are consulted above.
 * OW-094 D1: launch supplies `familyResolution: { family, slug }` for a configured family.
 * Keep the family and mark it `family-unresolved` until it has a slug for that family.
 */
export function runProfile(opts) {
  const role = agentRole(opts.agent);
  // opts.models is how tests state a configuration; a real run reads the one loaded for it.
  const configured = (opts.models || RUN_ENV?.models || {})[role] || {};
  const { family } = configured;
  let model = configured.model || '';
  let modelSource = model ? 'config' : 'codex default';
  if (family) {
    const resolution = opts.familyResolution;
    model = resolution?.family === family && typeof resolution.slug === 'string' && resolution.slug.trim()
      ? resolution.slug : '';
    modelSource = model ? 'family' : 'family-unresolved';
  }
  return {
    model,
    model_source: modelSource,
    ...(family ? { family } : {}),
    effort: opts.effort || configured.effort || FALLBACK_EFFORT,
    effort_source: opts.effort ? 'request' : configured.effort ? 'config' : 'fallback',
    speed: configured.speed || '',
    speed_source: configured.speed ? 'config' : 'codex default',
  };
}

// Plan_57: the preflight must probe the same permissions that the role will request.
export function sandboxModeFor(agent) {
  if (agent === 'codex-build') return 'workspace-write';
  if (agent === 'codex-scout' || agent === 'codex-review' || agent === 'codex-advisor' ||
      agent === 'codex-arbiter') return 'read-only';
  throw new Error(`unknown agent for sandbox mode: ${agent}`);
}

// OW-094 D1: omitting -m for an unresolved family silently lets Codex pick its default.
function modelArgsFor(agent, profile) {
  if (profile.model_source === 'family-unresolved') {
    throw new Error(`Role ${agentRole(agent)}: family ${profile.family} must be resolved at launch (OW-094).`);
  }
  return profile.model ? ['-m', profile.model] : [];
}

/**
 * Resume needs its own builder: exec resume has no -C or --sandbox, and must use the failed
 * run's frozen profile rather than today's configuration (Plan_80 E13/O4). S3 proved that
 * sandbox_mode=read-only keeps the resumed thread read-only; the worker supplies process cwd.
 * Isolation flags are explicit because the worker builds a continuation without loadRunEnv(),
 * from the parent's frozen env.json (Plan_80 E17): a CLEAN_ENV default would be undefined there.
 */
export function resumeArgs({ agent, profile, threadId, runDir, isolationFlags, recipientPins }) {
  if (sandboxModeFor(agent) !== 'read-only') {
    throw new RangeError('Only read-only agents can be resumed.');
  }
  if (typeof threadId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    throw new TypeError('Resume requires a UUID threadId.');
  }
  if (!profile || typeof profile !== 'object' || Array.isArray(profile) ||
      typeof profile.effort !== 'string' || !profile.effort.trim()) {
    throw new TypeError('Resume requires a frozen profile with non-empty effort.');
  }
  if (!Array.isArray(isolationFlags) ||
      ![...isolationFlags].every((flag) => typeof flag === 'string' && flag.length > 0)) {
    throw new TypeError('Resume requires explicit isolation flags.');
  }
  return [
    'exec',
    'resume',
    threadId,
    '--json',
    ...isolationFlags,
    '--ignore-user-config',
    '-c',
    `model_reasoning_effort=${profile.effort}`,
    ...(profile.speed ? ['-c', `service_tier=${profile.speed}`] : []),
    ...NO_SUBAGENTS,
    ...recipientArgs(recipientPins),
    ...runSandboxArgs(),
    ...directToolArgs(agent),
    ...modelArgsFor(agent, profile),
    '-c',
    'sandbox_mode=read-only',
    '--skip-git-repo-check',
    '--output-schema',
    path.join(runDir, 'schema.json'),
    '-o',
    path.join(runDir, agent === 'codex-review' ? 'review.json' : 'result.json'),
    '-',
  ];
}

export function codexArgs(opts, runDir, isGitRepo, profile = runProfile(opts), isolationFlags = CLEAN_ENV) {
  const sandboxMode = sandboxModeFor(opts.agent);
  const schema = path.join(runDir, 'schema.json');
  const effort = `model_reasoning_effort=${profile.effort}`;
  const modelArgs = modelArgsFor(opts.agent, profile);
  // Plan_56 D35: there is no identifier for ordinary speed; an unpinned tier adds no override.
  const speedArgs = profile.speed ? ['-c', `service_tier=${profile.speed}`] : [];
  const pins = recipientArgs(opts.recipientPins);
  // Plan_59: advisor uses schema-backed plain exec with the same read-only isolation as scout.
  // OW-097 D1: arbiter needs the same isolation for read-only probes and its own output schema.
  if (opts.agent === 'codex-scout' || opts.agent === 'codex-advisor' || opts.agent === 'codex-arbiter') {
    return [
      'exec',
      '--json',
      ...isolationFlags,
      '--ignore-user-config',
      '-c',
      effort,
      ...speedArgs,
      ...NO_SUBAGENTS,
      ...pins,
      ...runSandboxArgs(),
      ...modelArgs,
      '--sandbox',
      sandboxMode,
      ...(opts.agent === 'codex-scout' || !isGitRepo ? ['--skip-git-repo-check'] : []),
      '-C',
      opts.repo,
      '--output-schema',
      schema,
      '-o',
      path.join(runDir, 'result.json'),
      '-',
    ];
  }
  if (opts.agent === 'codex-build') {
    // --ignore-user-config is deliberately absent: with it Codex forces read-only and
    // every edit is rejected ("writing is blocked by read-only sandbox").
    return [
      'exec',
      '--json',
      ...isolationFlags,
      '-c',
      effort,
      ...speedArgs,
      ...NO_SUBAGENTS,
      ...pins,
      ...runSandboxArgs(),
      ...modelArgs,
      '--sandbox',
      sandboxMode,
      '-C',
      opts.repo,
      ...(isGitRepo ? [] : ['--skip-git-repo-check']),
      '--output-schema',
      schema,
      '-o',
      path.join(runDir, 'result.json'),
      '-',
    ];
  }
  // codex-review deliberately does NOT use the `review` subcommand. Two of its traits
  // break the contract this design rests on: it rejects a scope flag together with a
  // prompt ("the argument '--uncommitted' cannot be used with '[PROMPT]'"), so task.md
  // was silently discarded and the review rules never arrived; and it ignores
  // --output-schema, writing prose into -o, so the old JSON parsing of review.json could
  // only ever fail — which is what pushed a dispatcher into reviewing the diff itself.
  //
  // Plain `codex exec` honours the schema (proven by codex-scout), so the review comes
  // back as machine-checkable JSON. Scope lives in the prompt as a file list plus the
  // exact diff command computed by reviewScope(). Read-only through
  // --ignore-user-config, same as scout: review never needs write access.
  return [
    'exec',
    '--json',
    ...isolationFlags,
    '--ignore-user-config',
    '-c',
    effort,
    ...speedArgs,
    ...NO_SUBAGENTS,
    ...pins,
    ...runSandboxArgs(),
    ...directToolArgs(opts.agent),
    ...modelArgs,
    '--sandbox',
    sandboxMode,
    '-C',
    opts.repo,
    '--output-schema',
    schema,
    '-o',
    path.join(runDir, 'review.json'),
    '-',
  ];
}
