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
  writeStatus,
  abandonedBranchDrift,
} from '../write-meta.mjs';
import { TASK_HASH_SCHEME } from '../meta/chain.mjs';
import { orderInputName } from '../order-schema.mjs';
import { orderLabelReason, orderRuleMessage } from '../order-rules.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { runLine, startedLine, repeatHintLine } from '../run-receipts.mjs';
import { writeRunBytesAtomic } from '../atomic-json.mjs';
import { EXIT } from './exit-codes.mjs';
import { passGate } from './pass-gate.mjs';
import { sweepAbandonedRuns } from './abandoned-sweep.mjs';
import { setRun, ownAttempt, releaseAttempt, recordAttemptCredential } from './run-context.mjs';
import { writeOwnedRefusal } from './owned-refusal.mjs';
import { loadRunEnv, RUN_ENV, CLEAN_ENV, RECOVERY_BRAKE } from './run-env.mjs';
import { parseArgs, die, withActionRow } from './args.mjs';
import { settleTaskInput } from './task-input.mjs';
import { arbiterInputSection, arbiterStatusFields } from './arbiter-launch.mjs';
import { git, branchName, worktreeSnapshot } from './git-state.mjs';
import { readReviewScope } from './review-scope.mjs';
import { renderConventions } from './conventions.mjs';
import { buildLaunchSnapshot } from './launch-snapshot.mjs';
import { writeBuildBefore } from './build-evidence.mjs';
import { writeWorkerOrder } from './worker-order.mjs';
import { resumeSituationKind } from './resume-launch.mjs';
import { codexHomeRootRefusal } from './codex-home-root-guard.mjs';
import { questionsFromTexts } from './question-kind.mjs';
import { assembleTaskPrompt } from './task-prompt.mjs';
import { makeRunDir, runDirPath } from './run-dir.mjs';
import { markRunDirPath } from './run-id.mjs';
import { readSettlementMarking, registerAttempt } from './run-registration.mjs';
import { buildCodexMcpArgs } from './codex-mcp-args.mjs';
import { readCodexMcpNames } from './codex-mcp-names.mjs';
import { prepareLauncherHandoff, refuseLauncherHandoff } from './launcher-handoff.mjs';
import { recordDeliveryOrigin } from './delivery-origin.mjs';
import { runsRootResolution, staleOverrideRefusal } from './runs-root.mjs';
import { resolveProjectRunsDir } from './project-dir.mjs';
import { cleanupRetention } from '../retention.mjs';
import { validateNewScope, validateScope } from './scope-check.mjs';
import { probeSandbox, sandboxRefusal } from './sandbox-probe.mjs';
import { admitThroughSandboxSetup } from './sandbox-admission.mjs';
import { sandboxProbeForStatus } from './sandbox-probe-source.mjs';
import { acquireOrderClaim, orderClaimBusyText, unclaimedRaceRefusal } from './order-claim.mjs';
import { collectStartup, finishStartup, startupMark } from './startup-record.mjs';
import { startStartupDeadline } from './startup-timing.mjs';
import {
  codexAvailabilityRefusal, preflightRefusal, resolveRunPhase, taskPreflight,
} from './preflight.mjs';

export { runDirPath };

/**
 * The worker is this same program re-invoked as `--worker <runDir>`, so the path spawned
 * below is the CLI entry one level up — not this module, which has no command line of its own.
 */
const RUNNER_ENTRY = fileURLToPath(new URL('../run-codex.mjs', import.meta.url));

/**
 * Everything a run needs before a single token of someone else's quota is spent, and every
 * refusal that costs nothing: bad arguments, an open chain without a `continue:` grant, a busy
 * worktree, a dead Codex sandbox, a missing Codex CLI. All in the process the caller is free
 * to kill — so a killed caller can only ever interrupt a run that was already paid for.
 */
export async function launcher(argv = process.argv.slice(2)) {
  const deadline = startStartupDeadline();
  loadRunEnv();
  const opts = parseArgs(argv);
  const { task: taskText, header, taskBody } = settleTaskInput(opts);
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
  // Plan_60 D4c, 2026-09-24: two launchers of one order both billed. The claim comes before the sweep, or a
  // contender could close a run whose worker is admitting itself and start a second paid one.
  const claimStarted = startupMark(() => deadline.elapsed());
  const claim = await acquireOrderClaim({ projectRunsRoot, orderId: opts.orderId, role: 'launcher', deadline });
  const claimAcquired = startupMark(() => deadline.elapsed());
  if (claim.busy) die(orderClaimBusyText(opts.orderId, claim.holder), { action: 'run-in-progress', exit: EXIT.FAIL });
  try {
    // Dead unmarked runs get an explicit state before the branch and pass checks. One order
    // produced four of them, and without this pass an abandoned folder is indistinguishable
    // from a run still working: neither has meta.json. OW-098 D22 leaves marked attempts
    // that the gated closer cannot close for attach to evaluate.
    // OW-144 D1 takes recovery evidence only when needed. A fresh build captures its own
    // baseline after admission so edits made during launch enter that baseline.
    await sweepAbandonedRuns(projectRunsRoot, isGitRepo ? () => worktreeSnapshot(repoRoot) : undefined, { repoRoot });
    if (isGitRepo) {
      const drift = abandonedBranchDrift(projectRunsRoot, repoRoot, branchName(repoRoot));
      if (drift) {
        die(orderDiagnosticMessage('repository-detached-after-abandoned-run', {
          run: drift.run, branch: drift.branch,
        }), { action: 'repository-detached' });
      }
    }
    const runEnv = structuredClone(RUN_ENV);
    const gate = await passGate({ opts, taskText, header, projectRunsRoot, repoRoot, runEnv, beforeWait: claim.release });
    if ('exitCode' in gate) return gate.exitCode;
    const { taskHash, chain, startedChain, continuationGrant, advisorTask, arbiterInput, retryOf, resumedFrom, resumeInputs } = gate;
    const profile = resumedFrom ? resumeInputs.profile : gate.profile;
    // OW-102 D1: later passes carry the same `scope new:` list, already checked against disk
    // before the first pass could create any of the chain's own files.
    if (!continuationGrant && !retryOf && !resumedFrom) refuseScope(validateNewScope(repoRoot, opts.scopeNewPatterns));
    // Plan_60 D2: a signed-out Codex answers UNAVAILABLE (exit 5) before the paid sandbox probe;
    // a PATH miss, after one retry, is the free readiness-unconfirmed refusal (exit 1, Plan_78 D5).
    const availabilityStarted = startupMark(() => deadline.elapsed());
    const availability = await codexAvailabilityRefusal();
    const availabilityChecked = startupMark(() => deadline.elapsed());
    if (availability.unavailable) { process.stdout.write(`${withActionRow(availability.text, 'unavailable')}\n`); return EXIT.UNAVAILABLE; }
    if (!availability.available) die(availability.text, { action: availability.action, exit: EXIT.FAIL });
    const { codex } = availability;
    const homeRootRefusal = await codexHomeRootRefusal({ agent: opts.agent, repoRoot, codex });
    if (homeRootRefusal) die(homeRootRefusal.text, { action: 'codex-home-root', exit: EXIT.FAIL });
    // Review 2026-09-17: probe before the busy check so it sees writers that registered while the slow
    // probe waited; the dead refusal stays before retention to preserve old run artifacts.
    // OW-134: take the order claim first, then the setup lock, so admission has one lock order.
    let startup = {};
    let setupMarks;
    const { refusal, value, warning } = await admitThroughSandboxSetup({
      agent: opts.agent, codex, deadline,
      check: () => probeSandbox({ agent: opts.agent, repo: repoRoot, codex, deadline }),
      async admit(sandboxProbe, source, { check, setup } = {}) {
        const remaining = startupMark(() => deadline.remaining());
        if (sandboxProbe.outcome === 'dead') die(sandboxRefusal(sandboxProbe), { action: 'sandbox-dead', exit: EXIT.USAGE });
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
        // D25 applies the current marking switch after admission.
        let marking;
        try {
          marking = readSettlementMarking();
        } catch (error) {
          console.log(withActionRow(`FAIL — ${error.message}\n${orderDiagnosticMessage('run-not-created')}`, 'runner-fault'));
          return { value: EXIT.FAIL };
        }
        if (claim.unsupported) {
          const text = unclaimedRaceRefusal({
            projectRunsRoot, repoRoot, agent: opts.agent, slug: opts.slug, taskHash, orderId: opts.orderId,
            grantRun: header.grant?.run, chainBefore: chain,
          });
          if (text) die(text, { action: 'run-in-progress', exit: EXIT.FAIL });
        }
        const runDir = makeRunDir(markRunDirPath(runDirPath(projectRunsRoot, opts.slug)));
        setRun(runDir, opts.agent);
        // Written before the worker can start. From here on a killed runner leaves a folder that
        // says what it was and whose pid to check, instead of a folder that says nothing — the run
        // itself takes 20-25 minutes, far longer than the caller's default timeout, so being killed
        // mid-run is the normal way for this to end, not the exotic one.
        //
        // `pid` is the launcher's only until the worker exists, and the worker's from then on:
        // activeRun(), markAbandoned() and the reply guard all read `pid` as "the process whose
        // death means this unmarked run is abandoned", and after the spawn that process is the worker.
        setupMarks = setup;
        startup = startupMark(() => collectStartup({
          deadline, remaining, check, setup,
          claim: claim.claimed ? { started: claimStarted, acquired: claimAcquired } : undefined,
          availability: { started: availabilityStarted, checked: availabilityChecked },
        })) ?? {};
        const { runId } = await registerAttempt({
          marking, runDir, repoRoot, status: {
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
            sandbox_probe: sandboxProbeForStatus(sandboxProbe, source),
            startup,
          },
          registration: {
            orderId: opts.orderId, phase: opts.phase, agent: opts.agent,
            requestedModel: profile.model || null, requestedModelSource: profile.model_source,
          },
          owner: { pid: process.pid, processStartedAt: performance.timeOrigin },
        });
        ownAttempt(runDir);
        return { runFolder: path.basename(runDir), value: { runDir, runId } };
      },
    });
    if (refusal) die(refusal.text, { action: refusal.action, exit: refusal.exit });
    if (value === EXIT.FAIL) return value;
    const { runDir, runId } = value;

    // Printed before anything can go wrong: even a dispatcher that dies mid-run leaves the
    // orchestrator with a folder to look into.
    console.log(runLine(runDir, opts.orderId, runId));

    // Finalization follows registration, so persist its warning before a worker can write the reply.
    if (warning) writeStatus(runDir, { sandbox_setup_warning: warning });

    if (!resumedFrom && opts.agent === 'codex-build') {
      // OW-140 D1: resolve after admission so the worker uses the same argv even if the personal file changes.
      const names = readCodexMcpNames();
      const { args, unknownNames, unpassableNames } = buildCodexMcpArgs(names, opts.mcp ?? []);
      opts.mcpArgs = args;
      const unavailable = names === 'unavailable';
      if (unavailable || unknownNames.length || unpassableNames.length) {
        writeStatus(runDir, { mcp_warning: orderDiagnosticMessage('personal-mcp-setup', {
          unavailable, unknownNames, unpassableNames,
        }) });
      }
    }

    const situationKind = resumedFrom ? resumeSituationKind(path.join(projectRunsRoot, resumedFrom)) : undefined;
    const reviewScope = !resumedFrom && opts.agent === 'codex-review' ? readReviewScope(repoRoot, opts.changeset) : null;
    const conventions = resumedFrom ? '' : renderConventions(repoRoot);
    const snapshot = buildLaunchSnapshot({
      opts, taskText, repoRoot, isGitRepo, runDir, advisorTask, arbiterInput, resumedFrom, resumeInputs, situationKind,
      isolationFlags: CLEAN_ENV, runEnv, recoveryBrake: RECOVERY_BRAKE, platform: process.platform,
      reviewScope, conventions, profile,
    });
    const prompt = resumedFrom ? null : assembleTaskPrompt({
      body: taskBody.bytes, opts, scope: reviewScope,
      questions: opts.agent === 'codex-scout' ? questionsFromTexts(opts.questions) : [],
      advisorTask, repoRoot, priorAdvice: arbiterInput && arbiterInputSection(arbiterInput.input),
    });
    const taskBodyLocation = prompt && taskBody.channel === 'file'
      ? { sha256: taskBody.sha256, offset: prompt.offset, length: prompt.length }
      : null;
    const files = snapshot.files.map((file) => file.name === 'task.md' && prompt
      ? { ...file, bytes: prompt.bytes }
      : file);
    for (const { name, bytes, atomicBytes } of files) {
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
      await writeOwnedRefusal({
        runDir, agent: opts.agent, route: 'console',
        reason: orderDiagnosticMessage('cmd-argument-transport', { argument: unsafe }),
        failure: { action: 'runner-fault', extraLines: [orderDiagnosticMessage('codex-not-started')], preStart: true },
      });
      return EXIT.FAIL;
    }
    // D31 binds the registered resume to the frozen thread before any worker handoff.
    if (resumedFrom) {
      const origin = recordDeliveryOrigin({
        runDir, predecessorDir: path.join(projectRunsRoot, resumedFrom),
        expected: { runId, orderId: opts.orderId, threadId: resumeInputs.thread_id },
      });
      if (!origin.ok) {
        await writeOwnedRefusal({
          runDir, agent: opts.agent, route: 'console',
          reason: orderDiagnosticMessage('delivery-origin-conflict'),
          failure: { action: 'runner-fault', preStart: true },
        });
        return EXIT.FAIL;
      }
    }
    const handoff = await prepareLauncherHandoff(runDir);
    if (handoff.refused) {
      await refuseLauncherHandoff(runDir, opts.agent, handoff.reason);
      return EXIT.FAIL;
    }
    if (handoff.marked) recordAttemptCredential(runDir, handoff.credential);
    writeWorkerOrder(runDir, {
      ...snapshot.workerOrder,
      launcherPid: process.pid,
      taskBody: taskBodyLocation,
      ...(handoff.marked ? { handoffToken: handoff.token } : {}),
      codex,
    });

    // detached + unref + no stdio: the worker leaves the caller's process group, so a Ctrl+C
    // or a timeout kill aimed at the dispatcher's shell does not reach it, and it holds no
    // pipe that could fill up and stall once nobody is reading.
    const worker = spawn(process.execPath, [RUNNER_ENTRY, '--worker', runDir], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: repoRoot,
    });
    const started = await new Promise((resolve, reject) => {
      worker.once('spawn', () => resolve(true));
      worker.once('error', (err) => {
        writeOwnedRefusal({
          runDir, agent: opts.agent, route: 'console', credential: handoff.credential, withdrawHandoff: true,
          reason: orderDiagnosticMessage('run-worker-start-failure', { message: err.message }),
          failure: { action: 'runner-fault', extraLines: [orderDiagnosticMessage('codex-not-started')], preStart: true },
        }).then(() => resolve(false), reject);
      });
    });
    if (!started) return EXIT.FAIL;
    releaseAttempt(runDir);
    worker.unref();
    const completedStartup = startupMark(() => finishStartup(startup, deadline, setupMarks));
    writeStatus(runDir, { pid: worker.pid, runner_pid: worker.pid, process_started_at: null,
      ...(completedStartup && { startup: completedStartup }),
    });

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
