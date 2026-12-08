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
import { writeRunJsonAtomic } from '../atomic-json.mjs';
import { EXIT } from './exit-codes.mjs';
import { passGate } from './pass-gate.mjs';
import { sweepAbandonedRuns } from './abandoned-sweep.mjs';
import { setRun, ownAttempt, releaseAttempt, recordAttemptCredential } from './run-context.mjs';
import { writeOwnedRefusal } from './owned-refusal.mjs';
import { loadRunEnv, RUN_ENV, CLEAN_ENV, RECOVERY_BRAKE } from './run-env.mjs';
import { parseArgs, die, withActionRow } from './args.mjs';
import { settleTaskInput } from './task-input.mjs';
import { questionsFromTexts, questionListLines } from './question-kind.mjs';
import { adviseSection, decisionLedgerSection } from './advise-carry.mjs';
import { arbiterInputSection, arbiterStatusFields } from './arbiter-launch.mjs';
import { schemaFor } from './schemas.mjs';
import { INSTRUCTIONS } from './prompts.mjs';
import { git, branchName, worktreeSnapshot, reviewScope } from './git-state.mjs';
import { makeRunDir, runDirPath } from './run-dir.mjs';
import { markRunDirPath } from './run-id.mjs';
import { readSettlementMarking, registerAttempt } from './run-registration.mjs';
import { writeBuildBefore } from './build-evidence.mjs';
import { agentRole } from '../agents.mjs';
import { resolveSilencePolicy } from '../silence-policy.mjs';
import { resolveWatchdogArming } from '../silence-watchdog-arming.mjs';
import { resolveRecoveryPolicy } from '../recovery-policy.mjs';
import { codexArgs, runProfile } from './codex-args.mjs';
import { prepareLauncherHandoff, refuseLauncherHandoff } from './launcher-handoff.mjs';
import { writeWorkerOrder } from './worker-order.mjs';
import { resumeSituationKind, writeResumeArtifacts, resumeWorkerFields } from './resume-launch.mjs';
import { unsafeForCmd } from './codex-cmd.mjs';
import { runsRootResolution, staleOverrideRefusal } from './runs-root.mjs';
import { resolveProjectRunsDir } from './project-dir.mjs';
import { cleanupRetention } from '../retention.mjs';
import { renderConventions } from './conventions.mjs';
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
  // Plan_60 D4c, 2026-09-24: two launchers of one order both billed. The claim comes before the sweep, or a
  // contender could close a run whose worker is admitting itself and start a second paid one.
  const claim = await acquireOrderClaim({ projectRunsRoot, orderId: opts.orderId, role: 'launcher' });
  if (claim.busy) die(orderClaimBusyText(opts.orderId, claim.holder), { action: 'run-in-progress', exit: EXIT.FAIL });
  try {
    // Dead unmarked runs get an explicit state before the branch and pass checks. One order
    // produced four of them, and without this pass an abandoned folder is indistinguishable
    // from a run still working: neither has meta.json. OW-098 D22 leaves marked attempts
    // that the gated closer cannot close for attach to evaluate.
    // The snapshot is passed in because meta/ makes no git calls of its own: it is the only way an
    // abandoned run can be closed with the files it left behind rather than with a bare label.
    await sweepAbandonedRuns(projectRunsRoot, isGitRepo ? worktreeSnapshot(repoRoot) : undefined);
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
    const { taskHash, chain, startedChain, continuationGrant, advisorTask, arbiterInput, retryOf, resumedFrom, resumeInputs } = gate;
    // OW-102 D1: later passes carry the same `scope new:` list, already checked against disk
    // before the first pass could create any of the chain's own files.
    if (!continuationGrant && !retryOf && !resumedFrom) refuseScope(validateNewScope(repoRoot, opts.scopeNewPatterns));
    // Plan_60 D2: a signed-out Codex answers UNAVAILABLE (exit 5) before the paid sandbox probe;
    // a PATH miss, after one retry, is the free readiness-unconfirmed refusal (exit 1, Plan_78 D5).
    const availability = await codexAvailabilityRefusal();
    if (availability?.unavailable) { process.stdout.write(`${withActionRow(availability.text, 'unavailable')}\n`); return EXIT.UNAVAILABLE; }
    if (availability) die(availability.text, { action: availability.action, exit: EXIT.FAIL });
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
    // D25 applies the current marking switch after admission, with RUN_ENV still frozen for execution.
    const profile = resumedFrom ? resumeInputs.profile : runProfile(opts);
    let marking;
    try {
      marking = readSettlementMarking();
    } catch (error) {
      console.log(withActionRow(`FAIL — ${error.message}\n${orderDiagnosticMessage('run-not-created')}`, 'runner-fault'));
      return EXIT.FAIL;
    }
    if (claim.unsupported) {
      const text = unclaimedRaceRefusal({
        projectRunsRoot, repoRoot, slug: opts.slug, taskHash, orderId: opts.orderId,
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
    await registerAttempt({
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
        sandbox_probe: sandboxProbe,
      },
      registration: {
        orderId: opts.orderId, phase: opts.phase, agent: opts.agent,
        requestedModel: profile.model || null, requestedModelSource: profile.model_source,
      },
      owner: { pid: process.pid, processStartedAt: performance.timeOrigin },
    });
    ownAttempt(runDir);

    // Printed before anything can go wrong: even a dispatcher that dies mid-run leaves the
    // orchestrator with a folder to look into.
    console.log(runLine(runDir, opts.orderId));

    // Plan_80 E13: resume artifacts come only from the named pass, never today's repository.
    let scope = null;
    let questions = [];
    if (!resumedFrom) {
      scope = opts.agent === 'codex-review' ? reviewScope(repoRoot, opts.changeset) : null;
      if (scope) {
        fs.writeFileSync(
          path.join(runDir, 'scope.txt'),
          `${scope.label}\n${scope.diffCommand}\n${scope.files.join('\n')}\n`,
        );
      }

      // The sub-questions this run will be graded against come only from the task document's
      // `Questions` section. They are written before the task is assembled so the prompt and verdict
      // read the same ordered list, including a valid one-question order.
      questions = opts.agent === 'codex-scout' ? questionsFromTexts(opts.questions) : [];
      if (opts.agent === 'codex-scout') {
        fs.writeFileSync(path.join(runDir, 'questions.json'), `${JSON.stringify(questions, null, 2)}\n`);
      }
      if (advisorTask) {
        fs.writeFileSync(path.join(runDir, 'advisor-task.json'), `${JSON.stringify(advisorTask, null, 2)}\n`);
      }
      if (arbiterInput) writeRunJsonAtomic(path.join(runDir, 'arbiter-input.json'), arbiterInput.input);

      if (opts.agent === 'codex-build') {
        fs.writeFileSync(path.join(runDir, 'scope.txt'), `${opts.scopePatterns.join('\n')}\n`);
      }
    }

    // Which environment this run actually got. Without it a replay months later cannot tell
    // whether the operator's hooks were in play, and that is the first question a run that
    // wandered off task raises.
    fs.writeFileSync(path.join(runDir, 'env.json'), `${JSON.stringify(RUN_ENV, null, 2)}\n`);

    if (resumedFrom) {
      writeResumeArtifacts({ runDir, inputs: resumeInputs, note: taskText,
        situationKind: resumeSituationKind(path.join(projectRunsRoot, resumedFrom)) });
    } else {
      // The extra sections carry the two things prose could not enforce: what has to be answered,
      // and what may be edited. Both also go to disk as questions.json / scope.txt, so the verdict
      // is computed from the same list Codex was handed, not from a second reading of the wording.
      const sections = [`## Operator task (verbatim)\n\n${taskText}`];
      const scopeResults = adviseSection(advisorTask);
      if (scopeResults) sections.push(scopeResults);
      const ledger = decisionLedgerSection(advisorTask);
      if (ledger) sections.push(ledger);
      const priorAdvice = arbiterInput && arbiterInputSection(arbiterInput.input);
      if (priorAdvice) sections.push(priorAdvice);
      if (questions.length) {
        sections.push(
          [
            '## Sub-questions, each requires a separate response',
            '',
            questionListLines(questions).join('\n'),
            '',
            'A missed sub-question fails the run; a response containing only coordinates counts as missed.',
          ].join('\n'),
        );
      }
      if (opts.agent === 'codex-build') {
        sections.push(
          [
            '## Scope (hard boundary)',
            '',
            'Only these may be changed:',
            opts.scopePatterns.map((p) => `- ${p}`).join('\n'),
            '',
            'Do not touch any file outside this list — even if it blocks the work or looks broken.',
            'Put the obstacle in leftovers instead of changing the file. The touched worktree is',
            'checked against this list after the run.',
          ].join('\n'),
        );
      }
      const conventions = renderConventions(repoRoot);
      if (conventions) sections.push(conventions);
      sections.push(`## Instructions for Codex\n\n${INSTRUCTIONS[opts.agent](opts, scope, questions)}`);
      fs.writeFileSync(path.join(runDir, 'task.md'), `${sections.join('\n\n')}\n`);
      fs.writeFileSync(
        path.join(runDir, 'schema.json'),
        `${JSON.stringify(schemaFor(opts.agent, opts.phase), null, 2)}\n`,
      );

      if (opts.agent === 'codex-build') writeBuildBefore({ runDir, repoRoot, isGitRepo, scopePatterns: opts.scopePatterns });
    }

    // The worker's entire order, on disk. Not passed as arguments: the launcher may be gone
    // when the worker needs to know what it is doing, and a folder that explains itself is
    // also the only way to read a run back months later.
    const resumedWorker = resumedFrom
      ? resumeWorkerFields({ inputs: resumeInputs, runDir, resumedFrom, isolationFlags: CLEAN_ENV })
      : null;
    const codexArgv = resumedWorker ? resumedWorker.args : codexArgs({ ...opts, repo: repoRoot }, runDir, isGitRepo, profile);
    const unsafe = process.platform === 'win32' ? unsafeForCmd(codexArgv) : undefined;
    if (unsafe) {
      await writeOwnedRefusal({
        runDir, agent: opts.agent, route: 'console',
        reason: orderDiagnosticMessage('cmd-argument-transport', { argument: unsafe }),
        failure: { action: 'runner-fault', extraLines: [orderDiagnosticMessage('codex-not-started')], preStart: true },
      });
      return EXIT.FAIL;
    }
    const handoff = await prepareLauncherHandoff(runDir);
    if (handoff.refused) {
      await refuseLauncherHandoff(runDir, opts.agent, handoff.reason);
      return EXIT.FAIL;
    }
    if (handoff.marked) recordAttemptCredential(runDir, handoff.credential);
    const silencePolicy = resolveSilencePolicy(opts.agent, opts.phase);
    writeWorkerOrder(runDir, {
      agent: opts.agent,
      slug: opts.slug,
      orderId: opts.orderId,
      repo: repoRoot,
      isGitRepo,
      launcherPid: process.pid,
      phase: opts.phase,
      budgetMinutes: RUN_ENV.budgets[agentRole(opts.agent)][opts.phase],
      silencePolicy,
      recoveryPolicy: {
        ...resolveRecoveryPolicy(opts.agent, opts.phase),
        brake: RECOVERY_BRAKE,
        watchdog: resolveWatchdogArming({ silencePolicy, brake: RECOVERY_BRAKE }),
      },
      scopeNew: opts.scopeNewPatterns,
      profile,
      ...(resumedWorker ? { resume: resumedWorker.resume } : {}),
      ...(handoff.marked ? { handoffToken: handoff.token } : {}),
      args: codexArgv,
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
