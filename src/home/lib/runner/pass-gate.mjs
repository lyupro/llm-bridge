/**
 * Decides, before anything is registered, whether a call attaches to an existing run of its order,
 * is a granted continuation, or is a refused repeat.
 *
 * Moved out of launcher.mjs unchanged (Plan_75 P0): the launcher sat at the 400-line gate, and the
 * 2026-10-03 TradeForge advise that died on model capacity showed this gate needs a retry path.
 * It is handed no run directory, so like preflight.mjs it cannot leave a folder behind a refusal.
 */
import { parseJsonText as parseFrozenJson } from '../json-file.mjs';
import path from 'node:path';
import { chainRuns, startedRuns, taskFingerprint, readJson } from '../write-meta.mjs';
import { die } from './args.mjs';
import { EXIT } from './exit-codes.mjs';
import { attach } from './attach.mjs';
import { readResumeInputs } from './resume-inputs.mjs';
import { normalizeRepoPath } from './project-dir.mjs';
import { continuationRefusal, retryRefusal, resumeRefusal, readyGrantLines } from './continuation.mjs';
import { handoffRefusal } from './handoff-refusal.mjs';
import { advisorTaskDecision } from './advise-carry.mjs';
import { arbiterInputDecision } from './arbiter-launch.mjs';
import { scopeRunRefusal } from './preflight.mjs';
import { orderInputName } from '../order-schema.mjs';
import { orderRuleMessage } from '../order-rules.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';

export async function passGate({ opts, taskText, header, projectRunsRoot, repoRoot, beforeWait }) {
  const decision = await passDecision({
    opts, taskText, header, projectRunsRoot, repoRoot,
    attachAt: (target) => attach({ ...target, beforeWait }),
  });
  const { refusal } = decision;
  if (refusal) die(refusal.text, { action: refusal.action, exit: refusal.exit });
  return decision;
}

export async function passDecision({ opts, taskText, header, projectRunsRoot, repoRoot, attachAt }) {
  // A second pass at the same task is a real need — after a timeout or a LIMIT the work has
  // to be finished — so it is allowed and made visible rather than forbidden. What is
  // forbidden is repeating by accident: the orchestrator saw the previous reply, the runner
  // did not, so only the orchestrator can decide there is something left to finish.
  //
  // The task is identified by its text as well as by its slug, because the slug is chosen by
  // whoever repeats the run: on 2026-08-02 a dispatcher whose launcher was killed restarted
  // the identical order as `<slug>-v2` and spent 46k on it. Refused before the folder exists,
  // like an impossible scope.
  const taskHash = taskFingerprint(taskText);
  const grant = header.grant;
  // Plan_80 E13: retry and resume repeat failed scope without spending advise's continuation.
  if (opts.agent === 'codex-advisor' && opts.phase === 'scope' && opts.continue && grant?.kind !== 'retry' && grant?.kind !== 'resume') {
    // OW-098 D14: a cross-order continue carries provenance into a fresh advisor scope.
    const sourceOrder = grant?.kind === 'continue'
      ? String(readJson(path.join(projectRunsRoot, grant.run, 'status.json'))?.order_id ?? '').trim() : '';
    if (!sourceOrder || sourceOrder === String(opts.orderId ?? '').trim()) {
      const text = [orderRuleMessage('advisor-scope-continuation', {
        phaseLabel: orderInputName('phase'), continueLabel: orderInputName('continue'),
      }), orderDiagnosticMessage('run-not-created')].join(' ');
      return { refusal: { text, action: 'grant-decision', exit: EXIT.USAGE } };
    }
  }
  let continuationGrant = grant?.kind === 'continue' ? grant : null;
  const retryOf = grant?.kind === 'retry' ? grant.run : null;
  const resumedFrom = grant?.kind === 'resume' ? grant.run : null;
  let resumeInputs = null;
  const chain = chainRuns(projectRunsRoot, repoRoot, opts.agent, opts.slug, taskHash, opts.orderId, grant?.run);
  const startedChain = startedRuns(projectRunsRoot, chain);
  // OW-073: the attach shortcut must not hand back another repository's verdict.
  if (grant) {
    const namedStatus = readJson(path.join(projectRunsRoot, grant.run, 'status.json'));
    if (typeof namedStatus?.repo === 'string' && namedStatus.repo.trim() &&
        normalizeRepoPath(namedStatus.repo) !== normalizeRepoPath(repoRoot)) {
      const text = [orderRuleMessage('repository-source', {
        violation: 'grant-mismatch', run: grant.run, runRepo: namedStatus.repo, taskFileRoot: repoRoot,
      }), orderDiagnosticMessage('run-not-created')].join(' ');
      return { refusal: { text, action: 'usage', exit: EXIT.USAGE } };
    }
  }
  const attachExistingRun = () => attachAt({
    runsRoot: projectRunsRoot, repo: repoRoot, agent: opts.agent, slug: opts.slug, taskHash, orderId: opts.orderId, chain,
    decisions: opts.decisions ? normalizeRepoPath(opts.decisions) : null,
    grantRun: continuationGrant?.run, isContinue: opts.continue, noWait: opts.noWait,
    retryRun: retryOf ?? undefined, resumeRun: resumedFrom ?? undefined,
  });
  let attachedExitCode = opts.continue ? await attachExistingRun() : null;
  if (attachedExitCode !== null) return { exitCode: attachedExitCode };

  if (grant) {
    const handoff = handoffRefusal(projectRunsRoot, startedChain, opts.orderId, grant);
    if (handoff) return { refusal: { text: handoff.message, action: handoff.action, exit: EXIT.USAGE } };
  }

  // The 2026-08-10_220535_plan25-2-install-table-two-roots incident exposed this ordering: an
  // invalid grant must refuse before attach can print an older run's verdict (Plan_63 D8: the
  // grant alone means continuation, so "grant without flag" no longer exists).
  // markAbandoned() ran before this gate, so a dead runner already has meta.json with FAIL.
  // A run without a verdict can therefore only still be in flight; ordinary repeats go through
  // attach() after this gate. Repeated continuation calls attach first because their grant is spent.
  if (grant?.kind === 'resume') {
    const resumeError = resumeRefusal(projectRunsRoot, startedChain, opts.orderId, grant, { agent: opts.agent, phase: opts.phase });
    if (resumeError) return { refusal: { text: resumeError, action: 'grant-decision', exit: EXIT.USAGE } };
    const frozen = readResumeInputs(path.join(projectRunsRoot, grant.run));
    if (!frozen.ok) {
      const text = [orderRuleMessage('resume-grant-usable', {
        violation: 'inputs-unusable', run: grant.run, reasons: frozen.reasons,
      }), orderDiagnosticMessage('run-not-created')].join(' ');
      return { refusal: { text, action: 'grant-decision', exit: EXIT.USAGE } };
    }
    resumeInputs = frozen.inputs;
    // OW-083 R1: a resume keeps the ledger of the frozen pass, including archived null ledgers.
    if (resumeInputs.agent === 'codex-advisor' && opts.decisions != null) {
      const frozenDecisions = parseFrozenJson(path.join(projectRunsRoot, grant.run, 'advisor-task.json'),
        resumeInputs.files['advisor-task.json']).decisions ?? null;
      if (frozenDecisions === null || normalizeRepoPath(opts.decisions) !== normalizeRepoPath(frozenDecisions)) {
        const text = [orderRuleMessage('resume-grant-usable', {
          violation: 'ledger-replaced', run: grant.run, frozenDecisions, decisions: opts.decisions,
        }), orderDiagnosticMessage('run-not-created')].join(' ');
        return { refusal: { text, action: 'grant-decision', exit: EXIT.USAGE } };
      }
    }
    const namedStatus = readJson(path.join(projectRunsRoot, grant.run, 'status.json'));
    // Plan_80 E13: a resume replays the named pass against its recorded continuation base.
    continuationGrant = String(namedStatus.continued_from ?? '').trim()
      ? { run: namedStatus.continued_from, reason: grant.reason } : null;
  } else if (grant?.kind === 'retry') {
    const retryError = retryRefusal(projectRunsRoot, startedChain, opts.continue, opts.orderId, grant);
    if (retryError) return { refusal: { text: retryError, action: 'grant-decision', exit: EXIT.USAGE } };
    const namedStatus = readJson(path.join(projectRunsRoot, grant.run, 'status.json'));
    // A run written before phases existed has none; for every agent but the advisor that is 'default'.
    const phaseOf = (value) => String(value ?? '').trim() || 'default';
    if (namedStatus.agent !== opts.agent || phaseOf(namedStatus.phase) !== phaseOf(opts.phase)) {
      const text = [orderRuleMessage('retry-pass-identity', {
        agent: namedStatus.agent, phase: namedStatus.phase,
      }), orderDiagnosticMessage('run-not-created')].join(' ');
      return { refusal: { text, action: 'grant-decision', exit: EXIT.USAGE } };
    }
    // Plan_75 D4, TradeForge capacity incident: retry advise against its original successful scope.
    continuationGrant = String(namedStatus.continued_from ?? '').trim()
      ? { run: namedStatus.continued_from, reason: grant.reason } : null;
  } else {
    const continuationError = continuationRefusal(
      projectRunsRoot,
      startedChain,
      opts.continue,
      opts.orderId,
      continuationGrant,
      { taskHash },
    );
    if (continuationError) return { refusal: { text: continuationError, action: 'grant-decision', exit: EXIT.USAGE } };
  }
  // Plan_59 D14: the grant is valid by now; an advise pass may continue only an OK scope run.
  const scopeRun = continuationGrant &&
    scopeRunRefusal({ agent: opts.agent, phase: opts.phase, runsRoot: projectRunsRoot, grantRun: continuationGrant.run });
  if (scopeRun) return { refusal: { text: scopeRun, action: 'grant-decision', exit: EXIT.FAIL } };
  // Plan_59 D22: the advise snapshot is read before the folder exists, so a broken scope result refuses for free.
  const advisor = !resumedFrom && opts.agent === 'codex-advisor'
    ? advisorTaskDecision({
      taskText, phase: opts.phase, runsRoot: projectRunsRoot, grantRun: continuationGrant?.run, decisions: opts.decisions,
    })
    : { advisorTask: null };
  if (advisor.refusal) return advisor;
  const { advisorTask } = advisor;

  // One order produced six Codex runs on 2026-08-03 because the caller's time ceiling made it
  // restart the synchronous launcher. A live same-order run is now the repeat target: attach
  // before creating a folder, probing Codex or spending another token.
  if (!opts.continue) attachedExitCode = await attachExistingRun();
  if (attachedExitCode !== null) return { exitCode: attachedExitCode };

  if (startedChain.length && !opts.continue) {
    const last = startedChain[startedChain.length - 1];
    const lastSlug = String(readJson(path.join(projectRunsRoot, last, 'status.json'))?.slug || '');
    const renamed = lastSlug && lastSlug.toLowerCase() !== String(opts.slug).toLowerCase();
    const text = [orderRuleMessage('repeat-task-grant-required', {
      violation: renamed ? 'renamed' : 'existing',
      continueLabel: orderInputName('continue'), slugLabel: orderInputName('slug'),
      slug: renamed ? lastSlug : opts.slug, count: startedChain.length, latest: path.join(projectRunsRoot, last),
      hints: readyGrantLines(projectRunsRoot, startedChain),
    }), orderDiagnosticMessage('run-not-created')].join(' ');
    return { refusal: { text, action: 'grant-decision', exit: EXIT.USAGE } };
  }

  // OW-097 D4: only a fresh launch freezes inputs. Attach and resume use the existing pass.
  const arbiter = !resumedFrom && opts.agent === 'codex-arbiter'
    ? arbiterInputDecision({ taskText, projectRunsRoot, repoRoot })
    : { arbiterInput: null };
  if (arbiter.refusal) return arbiter;
  const { arbiterInput } = arbiter;
  return { taskHash, chain, startedChain, continuationGrant, advisorTask, arbiterInput, retryOf, resumedFrom, resumeInputs };
}
