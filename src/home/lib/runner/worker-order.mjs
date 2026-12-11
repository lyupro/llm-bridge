/**
 * The order the launcher leaves for the worker: worker.json in the run folder.
 *
 * After the launcher/worker split this file is the only connection between the two halves, and the
 * worker never re-reads the CLI or the configuration — a run that consulted config.json twice could
 * end up honouring two different limits. It carries `agent`, `slug`, `order_id`, `repo`,
 * `is_git_repo`, `launcher_pid`, `phase`, `budget_minutes`, `silence_policy`, `recovery_policy`,
 * `scope_new`, `profile`, `read_prompt_protocol`, `review_upstream`, `resume`, `args` and `git_read`. worker.mjs reads `repo`, `agent`, `args`,
 * `is_git_repo` and `budget_minutes`. It reads `git_read` to verify the binding (Plan_85 D32)
 * and its `delivery` permission (D39) before activation. The rest is deliberate: those
 * fields are what a run folder read back months later needs in order to explain itself — which
 * order it belonged to, which new paths it declared included, and which worker was actually
 * ordered. Nothing may be dropped from this shape without changing worker.mjs and saying so out
 * loud; `docs/worker-contract.md` is the document that says it.
 *
 * It lives beside launcher.mjs rather than inside it because writing this contract is its own job,
 * and the launcher had grown past the size limit while the contract was buried in the middle of it.
 */
import fs from 'node:fs';
import path from 'node:path';

export function workerOrder({
  agent,
  slug,
  orderId,
  repo,
  isGitRepo,
  launcherPid,
  phase,
  budgetMinutes,
  silencePolicy,
  recoveryPolicy,
  scopeNew,
  profile,
  readPromptProtocol,
  reviewUpstream,
  resume,
  args,
  gitRead,
}) {
  return {
    agent,
    slug,
    order_id: orderId,
    repo,
    is_git_repo: isGitRepo,
    launcher_pid: launcherPid,
    phase,
    // D2: the phase's wall-clock budget is frozen before the worker, never re-read from config.
    budget_minutes: budgetMinutes,
    silence_policy: silencePolicy,
    recovery_policy: recoveryPolicy,
    scope_new: scopeNew,
    // Which worker was ordered, and where each half of that answer came from. Recorded separately
    // from args because an absent flag says nothing: a run without `-m` looked exactly like a run
    // whose configured model had never been read, which is how a pinned profile went unnoticed for
    // three releases (2026-08-26).
    profile,
    read_prompt_protocol: readPromptProtocol,
    // D50 keeps the frozen destination separate from base argv so each attempt can build its own provider block.
    review_upstream: agent === 'codex-review' ? reviewUpstream : null,
    resume: resume ?? null,
    args,
    git_read: gitRead == null ? null : {
      launch_id: gitRead.launchId,
      digest: gitRead.digest,
      record_file: gitRead.recordFile,
      expires_at: gitRead.expiresAt,
      delivery: gitRead.delivery ?? null,
    },
  };
}

export function writeWorkerOrder(runDir, fields) {
  fs.writeFileSync(
    path.join(runDir, 'worker.json'),
    `${JSON.stringify(workerOrder(fields), null, 2)}\n`,
  );
}
