/**
 * The half that outlives the caller: Codex itself, the "after" snapshots, the verdict.
 *
 * It takes its whole order from worker.json, written by launcher.mjs into the run folder —
 * after the split that file is the only connection between the two halves. Read here:
 * `repo`, `agent`, `args`, `is_git_repo`, `budget_minutes`, `order_id`, `silence_policy`,
 * `recovery_policy`, `task_body` and `handoff_token` (marked attempts only). Written there: those fields plus
 * `phase`, `slug`, `launcher_pid` and `scope_new`, which nothing here needs but a run folder read back
 * months later does. The launcher must write the selected phase's budget into worker.json before
 * spawning this half, so the worker never re-reads config.json and one run cannot acquire two
 * configurations.
 * Neither side may change the shape alone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJsonFileSync } from '../json-file.mjs';
import { collect, prepareVerdict, publishVerdict, exitCodeFor, AGENTS } from '../write-meta.mjs';
import { measureWriteRefusal } from '../meta/write-refusal-measurement.mjs';
import { setRun, adoptRun, ownAttempt, recordAttemptCredential } from './run-context.mjs';
import { closeWorkerAttempt } from './run-attempt-close.mjs';
import { acquireTerminalAuthority } from './attempt-authority.mjs';
import { publishSettlementIntent } from './settlement-intent.mjs';
import { applySettlementIntent } from './settlement-intent-apply.mjs';
import { runCodex } from './codex-cmd.mjs';
import { createSilenceWatchdog } from './silence-watchdog.mjs';
import { admitWorker, isHandoffAdmissionRefusal } from './worker-admission.mjs';
import { finishWorkerPass } from './worker-terminal.mjs';
import { orderClaimHolderText } from './order-claim.mjs';
import { EXIT } from './exit-codes.mjs';
import { commitRunRecord } from './run-autocommit.mjs';
import { reserveRecoveryChild } from './recovery-launch.mjs';
import { prepareLauncherHandoff } from './launcher-handoff.mjs';
import { writeOwnedRefusal } from './owned-refusal.mjs';
import { publishSendEvidence } from './send-evidence.mjs';

// Plan_80 E17/O5e: these seams make two attempts testable without a real Codex.
export const WORKER_DEPS = Object.freeze({
  admitWorker, runCodex, collect, reserveRecoveryChild, closeWorkerAttempt, commitRunRecord,
  acquireTerminalAuthority, publishVerdict, publishSettlementIntent, applySettlementIntent,
  prepareVerdict: (runDir, agent, exit, { stopFields }) =>
    prepareVerdict(runDir, agent, exit, { stopFields, measureWriteRefusal }),
  prepareChildHandoff: prepareLauncherHandoff,
  exit: (code) => process.exit(code),
});

/**
 * Runs the order in runDir and answers into reply.txt, never to a console — nothing here
 * may depend on anyone still being on the other end of a pipe.
 * Dependency seams allow the two-attempt sequence to be tested without a real Codex.
 */
export async function worker(runDir, deps = WORKER_DEPS) {
  const cfg = readJsonFileSync(path.join(runDir, 'worker.json'));
  setRun(runDir, cfg.agent);
  const admission = await deps.admitWorker({
    runDir, orderId: cfg.order_id,
    ...(Object.hasOwn(cfg, 'handoff_token') ? { handoffToken: cfg.handoff_token } : {}),
  });
  if (!admission.admitted) {
    // Plan_60 A4 r4: a replacement launcher may have closed this run while the worker was starting.
    if (admission.reason === 'claim-timeout') {
      const { written } = await writeOwnedRefusal({
        runDir, agent: cfg.agent, route: 'file', deps,
        reason: 'run worker was not admitted: the order claim stayed busy',
        failure: { action: 'run-in-progress', extraLines: [
          `Claim held by ${orderClaimHolderText(admission.holder)}`, 'Codex was not started; quota was not spent',
        ] },
      });
      // Plan_77 B6: publish the verdict before Git can wait on a lock or repository hook.
      if (written) deps.commitRunRecord({ runDir });
    }
    deps.exit(EXIT.FAIL);
    return;
  }
  ownAttempt(runDir);
  if (admission.credential !== undefined) recordAttemptCredential(runDir, admission.credential);

  const parent = await runPass(runDir, cfg, admission.credential, true, deps);
  if (!parent?.child) {
    deps.exit(parent === null ? EXIT.FAIL : exitCodeFor(parent.meta.status));
    return;
  }

  const { childDir, order } = parent.child;
  adoptRun(childDir, cfg.agent);
  const handoff = await deps.prepareChildHandoff(childDir);
  const childAdmission = handoff.refused ? { admitted: false, reason: handoff.reason } : await deps.admitWorker({
    runDir: childDir, orderId: order.order_id,
    ...(handoff.marked ? { handoffToken: handoff.token } : {}),
  });
  if (!childAdmission.admitted) {
    // OW-098 D22: a worker denied handoff acceptance has no authority to publish.
    if (!handoff.refused && isHandoffAdmissionRefusal(childAdmission.reason)) {
      deps.exit(EXIT.FAIL);
      return;
    }
    const { written } = await writeOwnedRefusal({
      runDir: childDir, agent: cfg.agent, route: 'file', deps,
      reason: `automatic continuation was not admitted: ${childAdmission.reason}`,
      failure: { action: 'fail-no-result', extraLines: ['Codex was not started; quota was not spent'], preStart: true },
    });
    if (written) deps.commitRunRecord({ runDir: childDir });
    deps.exit(EXIT.FAIL);
    return;
  }
  ownAttempt(childDir);
  if (childAdmission.credential !== undefined) recordAttemptCredential(childDir, childAdmission.credential);
  // E17/O5e: the child spends the recovery attempt; there is deliberately no loop.
  const child = await runPass(childDir, order, childAdmission.credential, false, deps);
  deps.exit(child === null ? EXIT.FAIL : exitCodeFor(child.meta.status));
}

function taskBodyMatches(task, { offset, length, sha256 }) {
  if (!Number.isInteger(offset) || offset < 0 || offset > task.length ||
      !Number.isInteger(length) || length < 0 || length > task.length - offset) return false;
  return createHash('sha256').update(task.subarray(offset, offset + length)).digest('hex') === sha256;
}

async function runPass(runDir, cfg, credential, allowRecovery, deps) {
  // OW-098 D29/D30 require the body witness and the stdin write to describe the same bytes.
  const task = fs.readFileSync(path.join(runDir, 'task.md'));
  const taskBody = cfg.task_body;
  let taskBodySha256 = null;
  if (taskBody !== null && typeof taskBody === 'object') {
    if (!taskBodyMatches(task, taskBody)) {
      const { written } = await writeOwnedRefusal({
        runDir, agent: cfg.agent, route: 'file', deps, credential,
        reason: 'task body integrity mismatch in task.md',
        failure: { action: 'fail-no-result', extraLines: ['Codex was not started; quota was not spent'], preStart: true },
      });
      if (written) deps.commitRunRecord({ runDir });
      return null;
    }
    taskBodySha256 = taskBody.sha256;
  }
  const watchdog = createSilenceWatchdog({
    runDir,
    arming: cfg.recovery_policy?.watchdog?.arming ?? 'off',
    thresholdMs: cfg.silence_policy?.threshold_ms ?? null,
  });
  const run = await deps.runCodex(
    cfg.args,
    task,
    path.join(runDir, 'events.jsonl'),
    cfg.budget_minutes,
    {
      cwd: cfg.repo, watchdog,
      ...(credential === undefined ? {} : { stopRequest: { runDir, credential } }),
      onSendOutcome: (send) => publishSendEvidence({ runDir, send, taskBodySha256 }),
      ...(cfg.codex === undefined ? {} : { codex: cfg.codex }),
    },
  );
  return finishWorkerPass({ runDir, cfg, run, credential, allowRecovery, writeReport }, deps);
}

function writeReport(runDir, agent) {
  // The home-write audit inventories this run-folder write in worker.mjs.
  // Human-readable report is carried inside the schema: a read-only scout cannot write
  // files itself, so the runner unpacks it.
  const resultPath = path.join(runDir, AGENTS[agent].result);
  if (agent !== 'codex-review') {
    try {
      const result = readJsonFileSync(resultPath);
      if (result.report_markdown) fs.writeFileSync(path.join(runDir, 'report.md'), `${result.report_markdown}\n`, 'utf8');
    } catch {
      // No parseable result — write-meta.mjs turns that into FAIL with the log reason.
    }
  }
}
