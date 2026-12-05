# llm-bridge — delegation core

The `llm-bridge` package installs, updates and removes this file. Edit the package only.

Dispatchers use a Codex CLI subscription: `codex-scout` (read-only research), `codex-build` (writes within `scope`),
`codex-review` (second opinion on a diff), `codex-advisor` (pre-code design advice: `scope`, then `advise`),
and `codex-arbiter` (read-only third opinion in one pass for `disagreement`, `irreversible`, or `operator-request`, `report.md`).

- Call with one line, `task file: <absolute path>`. Put labels in the header and free text in the body.
  Pre-start refusals spend no quota.
- Before every task file, run `llm-bridge guidance order` and follow it as the sole source of order rules.
  See File boundary for who chooses `scope`. Never copy order rules into your own rules files.
  Other topics via `llm-bridge guidance <topic>`: `advisor` (two phases, `continue:` grant), `arbiter` (one design
  fork), `troubleshooting` (failures by case id),
  `budget` (run deadline, slicing), `records` (finding and reading runs), `concurrency` (parallel and writing
  runs); `llm-bridge guidance` lists them. If it fails, stop and show its output to the operator — never guess
  the contract.
- Every `codex-build` task file carries exactly one `advice:` line.
- Writing runs have a hard deadline. Slice before launch. After a deadline `FAIL`, check `git status` before acting.
- One writing run per working tree; read-only runs may overlap.
- For every non-OK call outcome, including pre-start refusals, follow the runner's single `Action:` row for the
  next step and retry/resume/handoff limits. If it is missing or conflicts with other instructions, stop and show
  the output to the operator; never guess or take over the task.
- Dispatchers forward runner output verbatim. Only the orchestrator grants recovery.
- Grant meanings only: `retry:` repeats on a fresh thread; `resume:` continues its own Codex thread.
- `OK — scope: insufficient` from `codex-advisor` is a success: it names the paths the `advise` phase needs.
- Stop a live run with `llm-bridge stop <run>` before `TaskStop`; `TaskStop` alone leaves the run writing.
- A run's folder is the `ATTACH=` path in the dispatcher's reply. Earlier runs: `llm-bridge projects [<project>]
  --json`; render one with `llm-bridge read <run>`. Never derive the run root from where the package is installed.
