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
import { runProfile } from './codex-args.mjs';
import { attach } from './attach.mjs';
import { readResumeInputs } from './resume-inputs.mjs';
import { normalizeRepoPath } from './project-dir.mjs';
import { continuationRefusal, retryRefusal, resumeRefusal, readyGrantLines } from './continuation.mjs';
import { handoffRefusal } from './handoff-refusal.mjs';
import { advisorTaskDecision } from './advise-carry.mjs';
import { arbiterInputDecision } from './arbiter-launch.mjs';
import { scopeRunRefusal } from './preflight.mjs';
import { orderInputName, orderLabelsFor, passIdentityFor } from '../order-schema.mjs';
import { orderRuleMessage } from '../order-rules.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { conflictingOrderOwner, orderOwnerConflictText } from './order-owner.mjs';
import { GRANT_POLICY, RECORDED_STATUS, grantPolicyOf, isRecordedStatus } from './recorded-statuses.mjs';

// A run written before phases existed has none. For every agent but the advisor that is 'default'.
const phaseOf = (value) => String(value ?? '').trim() || 'default';
const sameRetryPass = (status, opts) => status.agent === opts.agent && phaseOf(status.phase) === phaseOf(opts.phase);

function arbitrationRepairLabels(runsRoot, startedChain, opts, run, profile) {
  const runDir = path.join(runsRoot, run);
  const verdict = readJson(path.join(runDir, 'meta.json'))?.status;
  if (!isRecordedStatus(verdict) || verdict === RECORDED_STATUS.OK || grantPolicyOf(verdict) === GRANT_POLICY.HANDOFF) {
    return [];
  }
  const labels = orderLabelsFor(opts.agent);
  const grant = { run };
  const repairs = [];
  const status = readJson(path.join(runDir, 'status.json'));
  if (!status) return repairs;
  if (labels.some(({ label }) => label === 'retry') && sameRetryPass(status, opts) &&
      !retryRefusal(runsRoot, startedChain, true, opts.orderId, grant, undefined, profile)) {
    repairs.push(orderInputName('retry'));
  }
  // OW-114 S2b1: a resume reuses the named run's inputs and takes a separate note.
  if (labels.some(({ label }) => label === 'resume') &&
      !resumeRefusal(runsRoot, startedChain, opts.orderId, grant, { agent: opts.agent, phase: opts.phase }) &&
      readResumeInputs(runDir).ok) {
    repairs.push(orderInputName('resume'));
  }
  return repairs;
}

function freshProfile(opts, runEnv) {
  const { models: requestedModels, ...profileOpts } = opts;
  const models = requestedModels || runEnv?.models;
  if (!models) throw new TypeError('The pass gate requires a model map for a fresh launch.');
  return Object.freeze(runProfile({ ...profileOpts, models }));
}

export async function passGate({ opts, taskText, header, projectRunsRoot, repoRoot, runEnv, beforeWait }) {
  const decision = await passDecision({
    opts, taskText, header, projectRunsRoot, repoRoot, runEnv,
    attachAt: (target) => attach({ ...target, beforeWait }),
  });
  const { refusal } = decision;
  if (refusal) die(refusal.text, { action: refusal.action, exit: refusal.exit });
  return decision;
}

export async function passDecision({ opts, taskText, header, projectRunsRoot, repoRoot, runEnv, attachAt }) {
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
  let profile;
  const chain = chainRuns(projectRunsRoot, repoRoot, opts.agent, opts.slug, taskHash, opts.orderId, grant?.run);
  const passIdentity = passIdentityFor(opts.agent);
  if (passIdentity === 'order-id' && grant?.kind !== 'resume') {
    // OW-114 S2b1: ordinary calls and retries must match the brief before attach. A resume carries only a note.
    const records = chain.map((run) => ({ run, status: readJson(path.join(projectRunsRoot, run, 'status.json')) }));
    const owner = conflictingOrderOwner(records, opts.orderId, taskHash);
    if (owner) {
      const ownerDir = path.join(projectRunsRoot, owner.run);
      const text = orderOwnerConflictText(owner, ownerDir, opts.orderId, passIdentity);
      return { refusal: { text, action: 'usage', exit: EXIT.USAGE } };
    }
  }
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
    const handoff = handoffRefusal(projectRunsRoot, startedChain, opts.orderId, grant, opts.agent);
    if (handoff) return { refusal: { text: handoff.message, action: handoff.action, exit: EXIT.USAGE } };
  }

  // The 2026-08-10_220535_plan25-2-install-table-two-roots incident exposed this ordering: an
  // invalid grant must refuse before attach can print an older run's verdict (Plan_63 D8: the
  // grant alone means continuation, so "grant without flag" no longer exists).
  // markAbandoned() closed dead unmarked runs before this gate. OW-098 D22 leaves dead marked
  // runs for attach() to settle. Ordinary repeats attach after this gate. Repeated continuation
  // calls attach first because their grant is spent.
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
    // OW-074 D3: order the exact profile that proves the retry can change models.
    profile = freshProfile(opts, runEnv);
    const retryError = retryRefusal(projectRunsRoot, startedChain, opts.continue, opts.orderId, grant, undefined, profile);
    if (retryError) return { refusal: { text: retryError, action: 'grant-decision', exit: EXIT.USAGE } };
    const namedStatus = readJson(path.join(projectRunsRoot, grant.run, 'status.json'));
    if (!sameRetryPass(namedStatus, opts)) {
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
      { agent: opts.agent, taskHash },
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
    const latest = path.join(projectRunsRoot, last);
    let values;
    if (passIdentity === 'order-id') {
      // OW-114: VaultForge was told to add continue: to its arbiter order, whose schema refuses it.
      values = {
        violation: 'arbitration', orderId: opts.orderId, latest, run: last,
        repairLabels: arbitrationRepairLabels(projectRunsRoot, startedChain, opts, last, profile ??= freshProfile(opts, runEnv)),
      };
    } else {
      const lastSlug = String(readJson(path.join(latest, 'status.json'))?.slug || '');
      const renamed = lastSlug && lastSlug.toLowerCase() !== String(opts.slug).toLowerCase();
      values = {
        violation: renamed ? 'renamed' : 'existing',
        continueLabel: orderInputName('continue'), slugLabel: orderInputName('slug'),
        slug: renamed ? lastSlug : opts.slug, count: startedChain.length, latest,
        hints: readyGrantLines(projectRunsRoot, startedChain, opts.agent),
      };
    }
    const text = [orderRuleMessage('repeat-task-grant-required', values), orderDiagnosticMessage('run-not-created')].join(' ');
    return { refusal: { text, action: 'grant-decision', exit: EXIT.USAGE } };
  }

  // OW-097 D4: only a fresh launch freezes inputs. Attach and resume use the existing pass.
  const arbiter = !resumedFrom && opts.agent === 'codex-arbiter'
    ? arbiterInputDecision({ taskText, projectRunsRoot, repoRoot })
    : { arbiterInput: null };
  if (arbiter.refusal) return arbiter;
  const { arbiterInput } = arbiter;
  if (!resumedFrom) profile ??= freshProfile(opts, runEnv);
  return { taskHash, chain, startedChain, continuationGrant, advisorTask, arbiterInput, retryOf, resumedFrom, resumeInputs,
    ...(resumedFrom ? {} : { profile }) };
}
