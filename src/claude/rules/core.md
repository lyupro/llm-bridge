# llm-bridge — delegation core

`llm-bridge` owns this file. Edit the package only.

Codex CLI subscription — `codex-scout` (read-only), `codex-build` (scoped edits), `codex-review` (diffs),
`codex-advisor` (design), `codex-arbiter` (read-only third opinion).

- As orchestrator, look for and send the first useful, eligible bridge order before your own work or waiting.
- Before working with any bridge or polling the operator on a method, run `llm-bridge guidance workflow` and follow it.
- One line — `task file: <absolute path>`. Header labels, body text. Pre-start refusals cost no quota.
- Before the first task file, read `llm-bridge guidance order-start` and follow it. Reuse it while in context.
  Reread after compaction or a package update. Derive the file boundary anew for each assignment.
  Read `llm-bridge guidance order-next` before any repeat. Never copy order rules into your own rules files.
  `llm-bridge guidance <topic>` covers `order`, `advisor`, `arbiter`, `troubleshooting`,
  `budget`, `records` and `concurrency`. `llm-bridge guidance` lists them. If guidance fails, stop and show
  its output to the operator — never guess the contract.
- Every `codex-build` task file carries exactly one `advice:` line.
- Slice writes for the hard deadline. After deadline `FAIL`, check `git status` first.
- One writer per working tree. Readers may overlap.
- For every non-OK call outcome, including pre-start refusals, follow the runner's single `Action:` row for the
  next step and retry/resume/handoff limits. If it is missing or conflicts with other instructions, stop and show
  the output to the operator; never guess or take over the task.
- Dispatchers forward runner output verbatim. Only the orchestrator grants recovery.
- Grant meanings only: `retry:` repeats on a fresh thread; `resume:` continues its own Codex thread.
- `OK — scope: insufficient` from `codex-advisor` is a success: it names the paths the `advise` phase needs.
- Stop a live run with `llm-bridge stop <run>` before `TaskStop`; `TaskStop` alone leaves the run writing.
- If the reply leaves a point open, run its `Essence:` command first. Open the full report only if it stays open.
- Get the run folder from `ATTACH=`. List past runs with `llm-bridge projects [<project>] --json`.
  Render with `llm-bridge read <run>`. Never infer the run root from the install path.
