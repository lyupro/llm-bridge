# troubleshooting

Match the symptom, run the check to confirm the case, and repair it only after confirmation. Case ids are stable, and an `Action:` row may name one.

## T01 — Sandbox refuses to write a file inside scope

**Symptom**

A build ends `FAIL` and the work looks unfinished even though the executor tried to write the file. The run folder's `stderr.log` contains `Failed to write file <absolute path>` for a path inside the order's scope, and `events.jsonl` records a failed `file_change` for the same path.

**Check**

The build reply's `Folder check:` row summarizes the runner's measurement of the refused folders, recorded in `meta.json` under `write_refusal.measurement`. For a folder, `confirmed` means the runner measured both findings below. Repair only those confirmed folders. If a folder is `not confirmed`, the repair does not apply. If the reply says `not measured` or has no `Folder check:` row, check by hand as below.

On Windows, inspect the folder holding the file with `icacls "<folder>"` and check its owner with `(Get-Acl -LiteralPath '<folder>').Owner`. This case is confirmed when `CodexSandboxOffline` owns the folder and the ACL lacks the sandbox write entry inherited from the repository root. Require both ACL findings. The write error has also appeared with an unidentified cause.

**Cause**

An earlier Codex run created the folder, so its sandbox account owns it. When Codex later added a new sandbox write identity at the repository root, inheritance could not rewrite the folder's permissions.

**Repair**

In PowerShell run as administrator, run `icacls "<folder>" /setowner <user> /T /C` and then `icacls "<folder>" /reset /T /C` for each affected folder. Without administrator rights, `/reset` fails with `Access is denied`. Re-run the same order afterward.

## T02 — Every run fails with `apply deny-read ACLs` after a crash

**Symptom**

Every run fails, and `codex sandbox -- cmd /c echo sandbox-ok` also fails with `windows sandbox failed: helper_unknown_error: apply deny-read ACLs`.

**Check**

In the Codex home's `.sandbox/sandbox.<date>.log`, look for `parse deny-read ACL state` naming `deny_read_acl_state.json` with `expected value at line 1 column 1`. The log entry and an empty state file together confirm this case. The Windows System log often records an unexpected shutdown (`Kernel-Power 41`) shortly before the failure.

**Cause**

An abrupt shutdown interrupted Codex while it rewrote the state file, leaving it empty. Every later sandbox setup fails while reading it.

**Repair**

With the operator's consent, rename `.sandbox/deny_read_acl_state.json` in the Codex home to preserve the original file. Run `codex sandbox -- cmd /c echo sandbox-ok` again so Codex recreates the file. Keep the current Codex installation.

## T03 — A Windows administrator prompt appears during a check or run

**Symptom**

Windows asks whether to allow a `codex-...-windows-...exe` to make changes while `llm-bridge doctor` or a run uses a fresh or temporary Codex home.

**Check**

Read the Codex sandbox log for that home. `sandbox setup required: sandbox setup marker missing or incompatible` confirms this case.

**Cause**

Codex performs a one-time elevated sandbox setup for each new Codex home.

**Repair**

Expect this prompt once per Codex home. Answering “No” is safe and leaves the sandbox unavailable in that home. Warn the operator before pointing a probe at an empty Codex home.

## T04 — An advise pass hits its deadline after going silent early

**Symptom**

A `codex-advisor` advise pass ends `FAIL` at its deadline.

**Check**

In the run folder's `events.jsonl`, compare the last event's timestamp with the start and the deadline. This case is confirmed when the last event occurred within the first few minutes of the pass and no events followed before the deadline.

**Cause**

Codex stalled early in the pass. In November 2026, all 17 measured advise deadline failures went silent within their first three minutes. None was still working at the deadline.

**Repair**

Repeat the same pass if the failed run's `Action:` row allows it. Keep the same deadline because the pass spent the remaining time stalled.

## T05 — Git refuses the repository as dubious ownership

**Symptom**

A pre-start refusal of the `repository` label reports that Git detected dubious ownership. The bridge created no run folder and spent no quota.

**Check**

The refusal names the checkout path, the folder owner and the user Git ran as. Compare the owner with that user. On Windows, check the owner with `(Get-Acl -LiteralPath '<checkout>').Owner`.

**Cause**

Git refuses a repository owned by another account. Inside the Codex Windows sandbox, Git runs under a sandbox account such as `CodexSandboxOffline`.

**Repair**

The operator decides how to proceed. The bridge never changes Git trust. If Git ran as a Codex sandbox account, do not add a Git exception for that account. The launch requires the operator's consent to run outside the sandbox through the host's approval flow. If the host refuses the launch, follow T06.

For other accounts, the operator may add an exception only after verifying the checkout and deciding to trust it. Under the identity that runs Git, use `git config --global --add safe.directory "<exact checkout path>"`. Never use the wildcard `*`. Then repeat the same order.

## T06 — The host refuses the launch before the runner starts

**Symptom**

The call returns the host's refusal, such as a Codex guardian denial citing data exfiltration or a missing permission rule. There is no `RUN=`, `ATTACH=` or `Action:` row from the bridge.

**Check**

Confirm that no run folder exists for the order and that the refusal text comes from the host.

**Cause**

The host's policy stopped the command before the runner started. A Codex guardian requires the operator's consent naming the data and its destination. Permission to run a command does not grant that consent.

**Repair**

Stop. Tell the operator that the runner never started and quote the host's reason. Ask one question. “Do you authorize sending this order's data to this recipient, or how should we proceed?” Name the data and recipient in the question.

Never repeat the same launch, change the command, start the runner by path, or switch shells to get around the refusal. Never write consent on the operator's behalf in `AGENTS.md`, a skill or a config. A Claude Code dispatcher keeps its own host-refusal reply.

## T07 — The repository root is the Codex home on Windows

**Symptom**

A `codex-build` refuses before the build starts and reports that no quota was spent. The refusal names the resolved repository root, the resolved Codex home and the observed release.

**Check**

Read both paths and the release in the refusal. The bridge checks whether the repository root and the worker's effective Codex home are the same directory.

**Cause**

On verified releases, the Codex Windows sandbox excludes a write root equal to `CODEX_HOME`. For an elevated workspace-write build with a confirmed directory match, the bridge refuses before starting the build only when the observed release is in its shipped list. Otherwise the normal launch checks proceed.

**Repair**

Use a separate working copy outside the Codex home or make the edit by hand. The bridge never changes sandbox settings, ACLs or Git trust.

## T08 — The dispatcher gate cannot read the order from the host transcript

**Symptom**

A dispatcher call ends at once with `FAIL — dispatcher gate: the order could not be read from the agent transcript <path>`, followed by an `Action:` row. No run folder exists and no quota was spent. The refusal may list the types of records skipped before the first message and the host version.

**Check**

Run `llm-bridge doctor` and read the host version it reports. Open the named transcript and look at its first records: the order is the first `user` message that is not flagged `isMeta`, and records of any other type before it are skipped. The gate fails closed when the first message is an `assistant` one, when that user message has no text, when a line before the order is not valid JSON, or when the order is not found within the first 1 MiB.

**Cause**

The host wrote the dispatcher transcript in a shape the gate cannot read. The gate never reads text from a service record, so an order that appears only inside one does not count.

**Repair**

Do not repeat the order unchanged and do not do the task yourself. Show the refusal, the skipped record types and the host version to the operator, who decides whether the host release or the gate needs changing. After the operator resolves it, repeat the same order.
