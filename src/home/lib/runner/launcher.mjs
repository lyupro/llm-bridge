/**
 * The half the caller can kill: every preparation and every refusal that costs no quota,
 * then the spawn of the worker and the immediate return; a repeated call waits for the reply.
 *
 * worker.json in the run folder is the only connection between the two halves after the split.
 * worker-order.mjs writes it and owns its shape and the reason for every field.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  writeFailure,
  writeStatus,
  markAbandoned,
  abandonedBranchDrift,
} from '../write-meta.mjs';
import { TASK_HASH_SCHEME } from '../meta/chain.mjs';
import { AGENTS } from '../agents.mjs';
import { orderInputName } from '../order-schema.mjs';
import { orderLabelReason, orderRuleMessage } from '../order-rules.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { BRAND_HOME } from '../brand-home.mjs';
import { runLine, startedLine, repeatHintLine } from '../run-receipts.mjs';
import { writeRunBytesAtomic } from '../atomic-json.mjs';
import { EXIT } from './exit-codes.mjs';
import { passGate } from './pass-gate.mjs';
import { setRun } from './run-context.mjs';
import { loadRunEnv, RUN_ENV, CLEAN_ENV, RECOVERY_BRAKE } from './run-env.mjs';
import { parseArgs, die, withActionRow } from './args.mjs';
import { settleTaskInput } from './task-input.mjs';
import { arbiterStatusFields } from './arbiter-launch.mjs';
import { git, branchName, worktreeSnapshot } from './git-state.mjs';
import { retireLaunch } from './git-binding.mjs';
import { reconcileGitReadLaunches } from './git-read-reconcile.mjs';
import { retireRunGitRead } from './git-read-retire-run.mjs';
import { prepareGitRead } from './launch-git-read.mjs';
import { checkGitReadCommand } from './git-read-preflight.mjs';
import { gitReadPreflightEvidence, writeGitReadPreflightEvidence } from './git-read-preflight-evidence.mjs';
import { gitReadDeliveryPermission } from './git-read-delivery.mjs';
import { publishGitReadBinding } from './git-read-publish.mjs';
import { GIT_READ_KEY_DELIVERY } from './worker-git-read.mjs';
import { renderConventions } from './conventions.mjs';
import { buildLaunchSnapshot } from './launch-snapshot.mjs';
import { missingReviewUpstreamRefusal } from './launch-payload.mjs';
import { writeBuildBefore } from './build-evidence.mjs';
import { writeWorkerOrder } from './worker-order.mjs';
import { resumeSituationKind } from './resume-launch.mjs';
import { codexHomeRootRefusal } from './codex-home-root-guard.mjs';
import { runsRootResolution, staleOverrideRefusal } from './runs-root.mjs';
import { resolveProjectRunsDir } from './project-dir.mjs';
import { cleanupRetention } from '../retention.mjs';
import { validateNewScope, validateScope } from './scope-check.mjs';
import { probeSandbox, sandboxRefusal } from './sandbox-probe.mjs';
import { acquireOrderClaim, orderClaimBusyText, unclaimedRaceRefusal } from './order-claim.mjs';
import {
  codexAvailabilityRefusal, preflightRefusal, resolveRunPhase, taskPreflight,
} from './preflight.mjs';

/**
 * The worker is this same program re-invoked as `--worker <runDir>`, so the path spawned
 * below is the CLI entry one level up — not this module, which has no command line of its own.
 */
const RUNNER_ENTRY = fileURLToPath(new URL('../run-codex.mjs', import.meta.url));

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return [
    [d.getFullYear(), p(d.getMonth() + 1), p(d.getDate())].join('-'),
    [p(d.getHours()), p(d.getMinutes()), p(d.getSeconds())].join(''),
  ].join('_');
};

/**
 * Never reuse a run folder. Two runs with the same slug inside the same second would
 * otherwise overwrite each other's task.md, log and result — and a status could then be
 * computed from another run's artifacts.
 */
export function makeRunDir(base) {
  fs.mkdirSync(path.dirname(base), { recursive: true });
  for (let n = 2, dir = base; ; n += 1) {
    try {
      fs.mkdirSync(dir);
      return dir;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      dir = [base, n].join('-');
    }
  }
}

export const runDirPath = (root, slug, runStamp = stamp()) => {
  // `2026-08-13_235525_2026-08-13_plan4-6g-ceiling-scope` duplicated the order date. Only the
  // directory copy is stripped: the slug stored in status.json stays verbatim, because a run
  // with neither order_id nor task_hash is found by its stored slug alone (meta/chain.mjs).
  const stripped = String(slug).replace(/^\d{4}-\d{2}-\d{2}[_-]/, '');
  // An order id that is nothing but a date would otherwise name a folder ending in `_`.
  const directorySlug = stripped || String(slug);
  return path.join(root, `${runStamp}_${directorySlug}`);
};

// D38 changes the consequence of a failed D29 check when key delivery is enabled.
export function gitReadPreflightDecision({ result, delivery }) {
  if (result?.outcome === 'ok') return {};
  const { command, expected } = result ?? {};
  let cause = 'unknown-result';
  let observed = result?.observed === undefined ? result?.stderrTail : result.observed;
  if (result instanceof Error) {
    cause = 'exception';
    observed = result.message;
  } else if (result?.outcome === 'skipped') {
    cause = 'not verified on this platform';
  } else if (result?.outcome === 'refused') {
    cause = result.cause ?? cause;
  }
  if (delivery) {
    return { refuse: orderDiagnosticMessage('git-read-preflight-refusal', { cause, command, expected, observed }) };
  }
  const detail = [command, observed].filter((value) => value !== undefined && value !== '')
    .map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join(': ');
  const summary = `Git-read preflight: ${cause}${detail ? ` (${detail})` : ''}`.replace(/\s+/g, ' ');
  const guidance = '. Key delivery is off; the launch continues. Refresh the llm-bridge CLI found inside the sandbox from the same installation before key delivery is enabled.';
  const limit = 300 - guidance.length;
  const excerpt = summary.length > limit ? `${summary.slice(0, limit - 1)}…` : summary;
  return { warn: excerpt + guidance };
}

/**
 * Everything a run needs before a single token of someone else's quota is spent, and every
 * refusal that costs nothing: bad arguments, an open chain without a `continue:` grant, a busy
 * worktree, a dead Codex sandbox, a missing Codex CLI. All in the process the caller is free
 * to kill — so a killed caller can only ever interrupt a run that was already paid for.
 */
export async function launcher(argv = process.argv.slice(2)) {
  loadRunEnv();
  const opts = parseArgs(argv);
  const { task: taskText, header } = settleTaskInput(opts);
  opts.phase = resolveRunPhase(opts, RUN_ENV.budgets);
  const resolution = runsRootResolution();
  // Plan_59 D5/D6: blind choices and design authority must be checked before the paid probe.
  const taskGate = taskPreflight({ agent: opts.agent, taskText, header, resolution });
  if (taskGate.refusal) die(taskGate.refusal, { action: 'usage', exit: EXIT.FAIL });
  const topLevel = git(opts.repo, ['rev-parse', '--show-toplevel']);
  const isGitRepo = topLevel.status === 0;
  const repoRoot = isGitRepo ? topLevel.stdout.trim() : opts.repo;
  // Plan_27 moved impossible scope failures ahead of the run directory: an absolute pattern had
  // already cost 18 minutes before the verdict could prove it matched nothing.
  // Plan_63 D6: only codex-build's header accepts `scope:` and `scope new:`; for the other agents both
  // lists are empty and the check passes. Only paths named in `scope new:` may be absent.
  const refuseScope = (refusal) => {
    if (refusal) die([orderLabelReason(orderInputName(refusal.label), orderRuleMessage('scope-pattern-refusal', {
      pattern: refusal.pattern, reason: refusal.reason, action: refusal.action,
    })), orderDiagnosticMessage('run-not-created')].join(' '), { action: 'usage' });
  };
  refuseScope(validateScope(repoRoot, opts.scopePatterns, opts.scopeNewPatterns));
  // Plan_77 D6: project-dir.mjs:84 recursively recreated a retired LLM_BRIDGE_RUNS_ROOT.
  // Refuse before that mkdir, using the same resolution that checked the advice header.
  const stale = staleOverrideRefusal(resolution);
  if (stale) die([stale, orderDiagnosticMessage('run-not-created')].join('\n'), { action: 'runs-root-retired', exit: EXIT.FAIL });
  const projectRunsRoot = resolveProjectRunsDir(resolution.root, repoRoot).dir;
  // Plan_60 D4c, 2026-09-24: two launchers of one order both billed. The claim comes before markAbandoned, or a
  // contender could close a run whose worker is admitting itself and start a second paid one.
  const claim = await acquireOrderClaim({ projectRunsRoot, orderId: opts.orderId, role: 'launcher' });
  if (claim.busy) die(orderClaimBusyText(opts.orderId, claim.holder), { action: 'run-in-progress', exit: EXIT.FAIL });
  try {
    // Folders left behind by a runner that was killed mid-run get an explicit state before
    // anything else happens. One order produced four of them, and without this pass an
    // abandoned folder is indistinguishable from a run still working: neither has meta.json.
    // The snapshot is passed in because meta/ makes no git calls of its own: it is the only way an
    // abandoned run can be closed with the files it left behind rather than with a bare label.
    for (const change of markAbandoned(projectRunsRoot, isGitRepo ? worktreeSnapshot(repoRoot) : undefined)) {
      // Plan_85 D32: a swept run can still have an active launch if its worker missed cleanup.
      await retireRunGitRead(path.join(projectRunsRoot, change.run), {
        stateDir: BRAND_HOME.stateDir, now: () => new Date(),
      });
    }
    await reconcileGitReadLaunches({ stateDir: BRAND_HOME.stateDir, now: () => new Date() });

    if (isGitRepo) {
      const drift = abandonedBranchDrift(projectRunsRoot, repoRoot, branchName(repoRoot));
      if (drift) {
        die(orderDiagnosticMessage('repository-detached-after-abandoned-run', {
          run: drift.run, branch: drift.branch,
        }), { action: 'repository-detached' });
      }
    }

    // The pass gate lives in pass-gate.mjs, Plan_75 P0.
    const gate = await passGate({ opts, taskText, header, projectRunsRoot, repoRoot, beforeWait: claim.release });
    if ('exitCode' in gate) return gate.exitCode;
    // D50 requires a launch destination before either preflight can spend quota.
    const { reviewUpstream, ...runEnv } = RUN_ENV;
    const reviewRefusal = missingReviewUpstreamRefusal(opts.agent, reviewUpstream);
    if (reviewRefusal) {
      console.log(withActionRow(reviewRefusal, 'runner-fault'));
      return EXIT.FAIL;
    }
    const { taskHash, chain, startedChain, continuationGrant, advisorTask, arbiterInput, retryOf, resumedFrom, resumeInputs } = gate;
    // OW-102 D1: later passes carry the same `scope new:` list, already checked against disk
    // before the first pass could create any of the chain's own files.
    if (!continuationGrant && !retryOf && !resumedFrom) refuseScope(validateNewScope(repoRoot, opts.scopeNewPatterns));

    const parentDir = resumedFrom ? path.join(projectRunsRoot, resumedFrom) : null;
    const preparedGitRead = prepareGitRead({ opts, repoRoot, parentDir, advisorTask, arbiterInput });
    if (preparedGitRead.refusal) die(preparedGitRead.refusal.text, { action: 'usage', exit: EXIT.USAGE });
    const { reviewScope, gitReadGrant, parentLaunchId } = preparedGitRead;

    // Plan_60 D2: a signed-out Codex answers UNAVAILABLE (exit 5) before the paid sandbox probe;
    // a PATH miss, after one retry, is the free readiness-unconfirmed refusal (exit 1, Plan_78 D5).
    const availability = await codexAvailabilityRefusal();
    if (availability?.unavailable) { process.stdout.write(`${withActionRow(availability.text, 'unavailable')}\n`); return EXIT.UNAVAILABLE; }
    if (availability) die(availability.text, { action: availability.action, exit: EXIT.FAIL });
    const homeRootRefusal = await codexHomeRootRefusal({ agent: opts.agent, repoRoot });
    if (homeRootRefusal) die(homeRootRefusal.text, { action: 'codex-home-root', exit: EXIT.FAIL });
    let gitReadPreflight;
    let gitReadPreflightElapsedMs;
    let permission;
    if (AGENTS[opts.agent]?.writes === false) {
      const start = performance.now();
      gitReadPreflight = await checkGitReadCommand({ agent: opts.agent, repo: repoRoot })
        .catch((error) => error instanceof Error ? error : new Error(String(error)));
      gitReadPreflightElapsedMs = performance.now() - start;
      const decision = gitReadPreflightDecision({ result: gitReadPreflight, delivery: GIT_READ_KEY_DELIVERY });
      if (decision.refuse) die(decision.refuse, { action: 'git-read-preflight', exit: EXIT.FAIL });
      if (decision.warn) process.stderr.write(`${decision.warn}\n`);
      permission = gitReadDeliveryPermission({ delivery: GIT_READ_KEY_DELIVERY, preflight: gitReadPreflight });
    }
    // Review 2026-09-17: probe before the busy check so it sees writers that registered while the slow
    // probe waited; the dead refusal stays before retention to preserve old run artifacts.
    const sandboxProbe = await probeSandbox({ agent: opts.agent, repo: repoRoot });
    if (sandboxProbe.outcome === 'dead') die(sandboxRefusal(sandboxProbe), { action: 'sandbox-dead' });

    // Everything that can refuse without touching the tree is asked here, after the probe so the
    // busy check sees writers that registered while it waited, and before makeRunDir below: on
    // 2026-09-19 a busy refusal left its folder inside ~/.claude and the live run's witness spent
    // every tool call demanding the orchestrator revert a directory the tool itself had created.
    // Exit 1, not the usage code 2: the order was correct, the host or the tree was not.
    const preflightError = preflightRefusal({ agent: opts.agent, projectRunsRoot, repoRoot });
    if (preflightError) die(preflightError, { action: 'run-in-progress', exit: EXIT.FAIL });

    let retention = null;
    try {
      retention = cleanupRetention(projectRunsRoot, RUN_ENV?.retention);
    } catch {
      // Plan_17 step 4 makes retention advisory housekeeping: one broken filesystem call must never
      // block a new run.
      retention = null;
    }

    if (claim.unsupported) {
      const text = unclaimedRaceRefusal({
        projectRunsRoot, repoRoot, agent: opts.agent, slug: opts.slug, taskHash, orderId: opts.orderId,
        grantRun: header.grant?.run, chainBefore: chain,
      });
      if (text) die(text, { action: 'run-in-progress', exit: EXIT.FAIL });
    }
    const runDir = makeRunDir(runDirPath(projectRunsRoot, opts.slug));
    setRun(runDir, opts.agent);

    // Written before the worker can start. From here on a killed runner leaves a folder that
    // says what it was and whose pid to check, instead of a folder that says nothing — the run
    // itself takes 20-25 minutes, far longer than the caller's default timeout, so being killed
    // mid-run is the normal way for this to end, not the exotic one.
    //
    // `pid` is the launcher's only until the worker exists, and the worker's from then on:
    // activeRun(), markAbandoned() and the reply guard all read `pid` as "the process whose
    // death means this run is abandoned", and after the spawn that process is the worker.
    writeStatus(runDir, {
      state: 'running',
      pid: process.pid,
      launcher_pid: process.pid,
      process_started_at: performance.timeOrigin,
      agent: opts.agent,
      slug: opts.slug,
      order_id: opts.orderId,
      phase: opts.phase,
      ...(taskGate.advice === undefined ? {} : { advice: taskGate.advice }),
      // Fingerprint of the order, so a later run of the same task finds this one whatever it
      // calls itself. Written here, before Codex starts, like everything the chain reads.
      task_hash: taskHash,
      task_hash_scheme: TASK_HASH_SCHEME,
      repo: repoRoot,
      ...arbiterStatusFields({ arbiterInput, resumeInputs }),
      started_at: new Date().toISOString(),
      // Which run of this task started the chain — the base every later pass is measured
      // against. Absent means this is the first pass.
      ...(startedChain.length ? { continues: startedChain[0] } : {}),
      // `continued_from` is the exact run the orchestrator named; `continues` above remains the chain base.
      ...(continuationGrant ? { continued_from: continuationGrant.run } : {}),
      // Plan_75: the repeated failed run; pass accounting skips runs carrying it.
      ...(retryOf ? { retry_of: retryOf } : {}),
      ...(resumedFrom ? { resumed_from: resumedFrom } : {}),
      ...(retention ? { retention } : {}),
      sandbox_probe: sandboxProbe,
    });

    // Printed before anything can go wrong: even a dispatcher that dies mid-run leaves the
    // orchestrator with a folder to look into.
    console.log(runLine(runDir, opts.orderId));
    if (gitReadPreflightElapsedMs !== undefined) {
      const { warning } = writeGitReadPreflightEvidence(runDir, gitReadPreflightEvidence({
        result: gitReadPreflight, delivery: GIT_READ_KEY_DELIVERY,
        platform: process.platform, elapsedMs: gitReadPreflightElapsedMs,
      }));
      if (warning) process.stderr.write(`${warning}\n`);
    }

    const situationKind = parentDir ? resumeSituationKind(parentDir) : undefined;
    const conventions = resumedFrom ? '' : renderConventions(repoRoot);
    const snapshot = buildLaunchSnapshot({
      opts, taskText, repoRoot, isGitRepo, runDir, advisorTask, arbiterInput, resumedFrom, resumeInputs, situationKind,
      isolationFlags: CLEAN_ENV, runEnv, recoveryBrake: RECOVERY_BRAKE, platform: process.platform,
      reviewScope, conventions,
    });
    for (const { name, bytes, atomicBytes } of snapshot.files) {
      const file = path.join(runDir, name);
      if (atomicBytes) writeRunBytesAtomic(file, bytes);
      else fs.writeFileSync(file, bytes);
    }
    if (!resumedFrom && opts.agent === 'codex-build') {
      writeBuildBefore({ runDir, repoRoot, isGitRepo, scopePatterns: opts.scopePatterns });
    }

    // The worker's entire order, on disk. Not passed as arguments: the launcher may be gone
    // when the worker needs to know what it is doing, and a folder that explains itself is
    // also the only way to read a run back months later.
    const unsafe = snapshot.unsafeArgument;
    if (unsafe) {
      const { reply } = writeFailure(
        runDir,
        opts.agent,
        orderDiagnosticMessage('cmd-argument-transport', { argument: unsafe }),
        { action: 'runner-fault', extraLines: [orderDiagnosticMessage('codex-not-started')], preStart: true },
      );
      console.log(reply);
      return EXIT.FAIL;
    }
    // D32 requires the confirmed binding bytes before the worker order can reference them.
    let gitRead;
    try {
      gitRead = publishGitReadBinding({
        runDir, grant: gitReadGrant, agent: opts.agent, phase: opts.phase ?? null,
        repoRoot, budgetMinutes: snapshot.workerOrder.budgetMinutes, now: new Date(), homeRoot: BRAND_HOME.root,
        ...(permission?.enabled ? { expectedHomeId: permission.preflight_home_id } : {}),
      });
      if (gitRead && permission) gitRead.delivery = permission;
      // D32 retires the parent terminally once the child holds the same grant.
      if (parentLaunchId !== null) await retireLaunch({ stateDir: BRAND_HOME.stateDir, launchId: parentLaunchId, now: new Date() });
    } catch (error) {
      const { reply } = writeFailure(runDir, opts.agent,
        orderDiagnosticMessage('git-read-binding-publication', { message: error.message }),
        { action: 'runner-fault', extraLines: [orderDiagnosticMessage('codex-not-started')], preStart: true });
      console.log(reply);
      return EXIT.FAIL;
    }
    writeWorkerOrder(runDir, { ...snapshot.workerOrder, launcherPid: process.pid, gitRead, reviewUpstream });

    // detached + unref + no stdio: the worker leaves the caller's process group, so a Ctrl+C
    // or a timeout kill aimed at the dispatcher's shell does not reach it, and it holds no
    // pipe that could fill up and stall once nobody is reading.
    const worker = spawn(process.execPath, [RUNNER_ENTRY, '--worker', runDir], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: repoRoot,
    });
    const started = await new Promise((resolve) => {
      worker.once('spawn', () => resolve(true));
      worker.once('error', (err) => {
        const { reply } = writeFailure(runDir, opts.agent,
          orderDiagnosticMessage('run-worker-start-failure', { message: err.message }),
          { action: 'runner-fault', extraLines: [orderDiagnosticMessage('codex-not-started')], preStart: true });
        console.log(reply);
        resolve(false);
      });
    });
    if (!started) return EXIT.FAIL;
    worker.unref();
    writeStatus(runDir, { pid: worker.pid, runner_pid: worker.pid, process_started_at: null });

    console.log(startedLine({
      agent: opts.agent, slug: opts.slug, orderId: opts.orderId, workerPid: worker.pid,
    }));
    console.log(repeatHintLine(orderInputName('order id')));
    return EXIT.OK;
  } finally {
    // Plan_60 D4c: release on refusals too; a registered worker must be able to claim admission.
    await claim.release();
  }
}
