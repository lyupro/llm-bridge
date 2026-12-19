# llm-bridge — delegation core

The `llm-bridge` package installs, updates and removes this file. Edit the package only.

Dispatchers use a Codex CLI subscription: `codex-scout` (read-only research), `codex-build` (scoped edits),
`codex-review` (diff review), `codex-advisor` (design advice), and `codex-arbiter` (read-only third opinion).

- Call with one line, `task file: <absolute path>`. Header for labels, body for free text.
  Pre-start refusals spend no quota.
- Before working with any bridge or polling the operator on a method, run `llm-bridge guidance workflow` and follow it.
- Before the first task file, read `llm-bridge guidance order-start` and follow it. Reuse it while in context.
  Reread after compaction or a package update. Derive the file boundary anew for each assignment.
  Read `llm-bridge guidance order-next` before any repeat. Never copy order rules into your own rules files.
  `llm-bridge guidance <topic>` covers `order`, `advisor`, `arbiter`, `troubleshooting`,
  `budget`, `records` and `concurrency`. `llm-bridge guidance` lists them. If guidance fails, stop and show
  its output to the operator — never guess the contract.
- Every `codex-build` task file carries exactly one `advice:` line.
- Slice writing runs before launch to meet the hard deadline. After a deadline `FAIL`, check `git status` first.
- One writing run per working tree; read-only runs may overlap.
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
