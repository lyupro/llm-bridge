# Architecture — llm-bridge

Вырезано из `CLAUDE.md` 2026-08-10 дословно (Plan_30): раздел нужен при работе в `src/` и `cli/`,
а грузился каждую сессию. Роутер, который сюда ведёт, стоит в `CLAUDE.md`.

## Architecture

Two independent halves share the repository:

**Package/installer** — `bin/llm-bridge.mjs` (argument dispatch only), reachable as
`llm-bridge` (the short `codexb` was removed with the rename, Plan_82 D3), over `cli/`:
`manifest.mjs` owns the install table, the seeded-file list and the `.llm-bridge-install.json`
record schema; `install/update/uninstall/doctor.mjs` are one command each, as are the run-store
commands `read` (renders one run), `projects` (inventory over `runs-inventory`/`table`), `prune`
(`prune-args` refuses, `prune-plan` decides, `prune.mjs` deletes) and `unlock` (closes running
records whose pid is dead or foreign, deletes nothing, never touches an alive pid); `hosts.mjs` resolves host
paths without touching disk; `settings-merge.mjs` registers the hooks without destroying foreign
ones, and finds its own by command rather than by matcher — the matcher is generated from a tool
list and changes whenever a host spelling is added. `update` compares sha256 fingerprints from the record: outdated files refresh silently,
hand-edited files stop the run unless `--force`.

**Runtime runner** — `src/`, installed into `~/.lyupro/.llm-bridge/lib/` (the guards into
`hooks/` beside it); only the agent and command markdown goes to the host's
`agents/llm-bridge/` and `commands/llm-bridge/`, because Claude Code reads those nowhere else.
Sources for a host's native folders sit under that host's name and repeat the target folder
(`src/claude/agents/`, `src/claude/commands/`, `src/codex/rules/`; Plan_64 B1/D7), so one source
folder never feeds two hosts:

- `run-codex.mjs` is the command line and the fork between two programs. A plain call is the
  **launcher** (`runner/launcher.mjs`): every refusal that costs no quota happens here, before the
  detached **worker** (`runner/worker.mjs`) is spawned. The split exists because the calling shell
  dies long before a 20-minute run does; the worker closes the run with artifacts either way.
- `brand-home.mjs` answers one question for both halves of the repository: where the host-side files
  live (`LLM_BRIDGE_HOME`, else `~/.lyupro/.llm-bridge/`) and whether that answer came from the
  override or the default. `run-config.mjs` and `cli/hosts.mjs` ask it; nothing derives that path
  from its own module location any more.
- `task-header.mjs` reads the orchestrator's metadata header of a task (`advice:`, `continue:`, `retry:`) for the
  runner and the producer hook alike (Plan_75 D5); it sits beside `order-schema.mjs` and `order-values.mjs` rather than under `runner/`
  because the hook needs the same answer before a runner exists.
- `answer-rules.mjs` owns every rule able to fail a FILLED answer after the run (OW-068, Plan_80 E21): each
  entry carries the sentence the agent's prompt states and the reason text the judge emits, so the model is told
  every rule it is judged by. Keyed by agent (`answer-rules/<agent>.mjs`, phases in `AGENT_PHASES`); each entry names `when` it is stated
  (`always`, or `startup-context` — only to an order with a startup-context question, Plan_60 D1). One place,
  `INSTRUCTIONS` in `runner/prompts.mjs`, renders the block for every agent with entries. Shared policy
  data (thresholds, phrase lists) lives in the agent file and feeds both sides. A family distinct from
  `order-rules`, which governs a task file before the run. One test table, `tests/answer-rules-judges.mjs`, names
  each judged agent's producers and `resolveStatus` entries; a new `if (agent === …)` branch without a catalog row,
  or one that takes a FAIL reason from an unregistered function, turns `tests/answer-rules-branches.test.mjs` red.
- `order-rules.mjs` and `order-diagnostics.mjs` own every refusal text of the order path (Plan_79 D3):
  a rule the orchestrator controls is defined once, with the sentence `llm-bridge guidance order`
  prints and the message the refusal site builds; a refusal outside order authoring is a diagnostic in
  a closed category. Definitions live by the place the orchestrator writes them (`order-rules/call.mjs`,
  `header.mjs`, `task-document.mjs`) and diagnostics by category (`order-diagnostics/<category>.mjs`);
  the two entry points are the only importers (D4). `order-text-record.mjs` is test-only provenance
  (D5): under `LLM_BRIDGE_TEST_TMP` the builders record what they hand out and every transport (`die`,
  the hooks' `deny`, the dispatcher handback, `{ refusal }`) journals a message not made of that output;
  `scripts/run-tests.mjs` fails the suite on any journal line. The journal is written only on a
  violation, so a failed write ends the process (D9): the module's one `catch` hands it to
  `journalFault`, which prints to fd 2, drops a marker in the root's sibling `<root>-faults` and exits
  `ORDER_TEXT_FAULT_EXIT` (70) in `finally` — no hook catch or `exit(0)` can hide it, and the runner
  fails on any marker. Each registry entry lists its `data`
  parameters (D6); any other parameter must itself be recorded output, checked before the builder
  records its result. Only the registry modules and the dispatcher protocol catalog
  (`dispatcher-protocol.mjs`, D8, one `checkedOrderText` call) may record text.
- `runner/` is one concern per module: `run-context` holds the run in progress, `run-env` reads
  `run-config.json`, `args` refuses the command line, `pass-gate` decides before registration whether a
  call attaches, continues or is a refused repeat (Plan_75) and resolves the one model profile that the
  registration, argv and `worker.json` then share (OW-074 D3), `retry-admission` decides whether an overloaded
  run may be retried (a different known model, never after two overloads in a row), `schemas`/`prompts` are what each agent is
  asked for, `git-state` snapshots the tree, `codex-args` decides what Codex is asked to run — model,
  reasoning depth and the flag set per agent, with `sandbox-flags` naming what the platform needs
  before a sandboxed process can start at all — while `codex-cmd` starts and stops that process and
  knows nothing about the arguments' meaning; `launch-payload` computes what one launch hands Codex
  (prompt text, schema, argument vector) without writing anything, so a consent card and the launch
  itself build the same bytes (Plan_85 D7, the launcher only writes them); `worker-order` writes the launcher's order into
  worker.json, `project-dir`/`runs-root` place the artifacts, `conventions` pastes the rules a run is judged by into `task.md` — the
  seeded host-wide `conventions.md` and the worked repository's optional `.codex-conventions.md`,
  verbatim under one heading, because "read file X" is hope and a run is free not to.
- `atomic-json.mjs` is the one way a JSON record is published, in the home (`writeHomeJsonAtomic`)
  and in run folders (`writeRunJsonAtomic`): flushed temporary renamed over the target, bounded
  `EPERM`/`EBUSY` retry, cleanup of its own temporary only. `status.json` and `meta.json` reach disk
  only through it (OW-067, Plan_81; guard `tests/meta/run-record-writers.test.mjs`).
- `write-meta.mjs` is the only reader of a finished run's artifacts. `meta/` splits it: `paths`
  (artifact reads and path matching), `chain` (earlier passes of the same task), `run-state`
  (`status.json` honesty, abandoned runs), `events` (the JSONL stream — the only module that knows
  it is JSONL), `startup` (a run that never began), `transport`/`deadline`/`outcome` (damaged
  evidence, killed runs, the declared outcome), `verdict` (OK/FAIL/LIMIT/UNAVAILABLE), `reply` (printed lines),
  `launch-rows` (rows from what the launcher recorded in `status.json` — retention, an inconclusive
  sandbox probe — applied once in `collect()` and once in `writeFailure()`, because the retention row
  once lived in five reply functions and was missing from the sixth path), `run-liveness` (the one
  judge of a recorded run: identity, heartbeat age, the fail-open `processMayBeAlive`, and the state
  closing it would write — `running`/`unverified`/`abandoned`/`finished`; it requires the run folder,
  because the reply guard once asked with a bare pid and read a reused number as a live run, Plan_57
  D27). The advisor path uses `meta/advisor-task.mjs` (task parser), `meta/advice-verdict.mjs`
  (pure judge), and `meta/advice-status.mjs` (run-folder adapter); `runner/advise-carry.mjs` takes the
  one snapshot of the scope result that both the advise prompt and the judge read (Plan_59 D22 — on
  2026-09-23 the judge read the scope folder while the prompt was handed nothing).
- `hooks/` holds the seven guards (`stop-guard` and `worktree-witness` beside those below). All fail
  open on anything they do not recognise except the dispatcher gate, which fails closed for a
  dispatcher whose order it cannot read (Plan_62 D7):
  `reply-guard.mjs` (SubagentStop) rejects a dispatcher reply that `meta.json` does not support or
  that stays silent about a live `codex-build` run of the same project, and records what the stop
  showed (`reply-witness.mjs`, `lib/dispatcher-model.mjs`); `order-gate.mjs`
  (PreToolUse) refuses a dispatcher call whose task text names no order id, or that carries `model`
  or meets a foreign-family subagent-model env (`lib/subagent-model-env.mjs`, Plan_67 D6); `worktree-lock.mjs`
  (PreToolUse) refuses a file edit inside a repository a live `codex-build` run holds;
  `prune-guard.mjs` (PreToolUse) refuses an agent-issued `llm-bridge prune`, matching the command
  line by spelling — so a new CLI name has to be added here too, or the alias walks past it.
  `dispatcher-gate.mjs` (PreToolUse on the shell tools and `SubagentHandback`, PostToolUse/Failure on
  the shell tools; decisions in `lib/dispatcher-gate.mjs`) lets a dispatcher run only the one
  `llm-bridge run` command its order yields and replaces its handback with the runner's stdout
  (Plan_62 D3/D8); the order comes from the first conversation message of the dispatcher's own transcript (`dispatcher-order-reader.mjs`, OW-136)
  (`lib/dispatcher-order.mjs`, D7). `reply-guard` yields after a handback and audits that every tool call
  passed the gate (`lib/dispatcher-stop.mjs`, D13/D15). The tool list the gate is registered on is
  `DISPATCHER_TOOLS` in `lib/hook-definitions.mjs` — one spelling of the handback tool.
- `state/` under the brand root is the package's only mutable state (Plan_62 D14): dispatcher state,
  the handback witness, the dispatcher-model record, the dispatcher contract record, guard counters and
  diagnostics. Its path comes only from `brandStateDir`/`BRAND_STATE_DIR` in `brand-home.mjs`.
- **Observations, not assumptions** (Plan_67). `lib/observation-ledger.mjs` owns the record shape — last
  observation apart from last confirmed violation and match, ordered by `seq` under the artifact lock; it knows no
  causes. Two adapters sit on it: `lib/handback-witness.mjs` (per-cause keys, migration of the old form,
  `legacy-untyped-unverified` history) and `lib/dispatcher-model.mjs` (`<host>|<type>`, the order gate's latch).
  `lib/untyped-stop.mjs` decides from evidence bound to the stop whether a subagent without `agent_type` was a
  dispatcher. The pin comes from `lib/dispatcher-pin.mjs` over `lib/install-owner-roots.mjs` and `lib/frontmatter.mjs`,
  which moved out of `cli/` so hooks can read the installed contract — the home has no `cli/`. `cli/handback-witness-check.mjs`
  and `cli/dispatcher-model-check.mjs` turn the two records into `doctor` rows for every host `cli/active-hosts.mjs`
  finds active — dispatcher activity in the last 24 hours, from records already written (D12). The pin needs a complete
  inventory, which only the operator declares: `cli/inventory-confirm.mjs` (`llm-bridge inventory confirm`, D11).
- **Installer is the package, execution is the home** (Plan_62 D17). `cli/hook.mjs` and
  `cli/run-launcher.mjs` are launchers: they resolve the brand home and import `lib/hook-entry.mjs` or the
  installed runner, never the package copy beside them — on 2026-09-24 a clone registered hook names the
  global 0.6.6 did not know and every shell call on the machine was refused. `cli/launcher-probe.mjs`
  (`hook --home`) decides whether the short command form may be registered at all.
- `cli/probe-contract.mjs` + `cli/probe-rig.mjs` run the one paid host session behind
  `doctor --probe-contract`; `cli/host-contract.mjs` judges the refusal contract,
  `cli/dispatcher-contract.mjs` the four dispatcher contracts, `cli/dispatcher-contract-record.mjs` keeps
  their verdicts in `state/dispatcher-contract.json` (D19). Both records are keyed by host version.
- **Accepted host versions for the host-tool channel ship as data in the home image** (Plan_84 D4).
  `src/home/host-tool-versions.json` is generated from the git-tracked probe records in
  `scripts/release-check/host-tool-records/` by `scripts/release-check/host-tool-versions.mjs` and copied into the
  home like any other image file, so a future adapter reads it beside its own code (the home has no `cli/`). A pair is
  listed only when one attempt has V, R and A all `verified`. The suite's byte check fails when the list and the
  records disagree, and the check never regenerates the list. Nothing reads the list yet: install, update, doctor and
  the adapter belong to the adapter plan (D5: an unlisted version falls back to the proven path, it is not refused).
- **A repository that is the Codex home is judged by directory identity** (Plan_86 D1, OW-106). The Windows Codex
  sandbox never grants write access to a root equal to `CODEX_HOME`, so such a build fails after spending quota.
  `lib/runner/codex-home-root.mjs` is the pure predicate behind the future pre-start refusal: it takes the child's
  home from `resolveCodexHome` (`lib/codex-home.mjs`), compares `dev`+`ino` of both realpaths, falls back to exact
  realpath strings only when an inode is missing, never case-folds, and answers `unknown` on any doubt (relative home,
  failed realpath or stat) — doubt means a normal launch.
  `lib/runner/codex-home-root-guard.mjs` is its only caller (Plan_86 D3): the launcher calls it once, after the
  readiness refusal and before the sandbox probe, so fresh, retry and continue passes share it and an attach never
  reaches it. Cheap facts first (`codex-build`, win32, `workspace-write` from `sandboxModeFor`, `elevated` from
  `platformSandboxArgs` — the worker's own policy), then S1 with `codexEnv(process.env)` and `repoRoot` as cwd, and
  only on `match` one bounded `codex --version` through `codexSpawnSpec` with that same cwd and environment, because
  readiness (`codex-availability.mjs`) runs `codex` without the repository cwd and could answer for another
  executable. No version cache. Only `listed` refuses (exit 1, troubleshooting T07); any doubt launches normally.
  The checked releases ship as data in the home image (Plan_86 D2): `src/home/codex-home-root-refusal-releases.json`,
  named for the one verified behaviour so it never mixes with the host-version list. `lib/runner/codex-home-root-refusal-releases.mjs`
  reads the copy in its own home (never a package copy or a cache), validates the whole file first — any bad row makes
  it `unreadable`, which never refuses — and matches the exact `codex-cli <SemVer>` line, no trimming or precedence.
  `scripts/release-check/codex-home-root-refusal-releases.mjs` renders the list from check records (Plan_86 D4,
  S4a). `scripts/release-check/codex-home-root-refusal-record.mjs` is the pure offline decoder of one record
  (schema 1, file `<uuid>.json`): it reparses the version from the raw `--version` stdout with the runtime parser
  and recomputes admission from observations, never from a stored verdict. Admission needs the control write to
  succeed with the replacement bytes, and the home-root launch to get an `ERROR_ACCESS_DENIED` receipt on open or
  write with the seed bytes unchanged. It also needs matching nonces and identities, plus release-specific policy
  evidence that the sandbox command and the model turn share one write-root policy no supported setting can widen.
  Any malformed, duplicate, misnamed or conflicting record stops generation before the list is touched; `--write`
  replaces the list atomically, and `--check` stays byte-exact.
- **Arbitration triggers have one owner** (OW-114 D1). `lib/meta/arbiter-policy.mjs` is a dependency-free table:
  for `disagreement`, `irreversible` and `operator-request` it states whether prior advise runs are required,
  whether one must recommend an option other than Position, which extra brief sections are required
  (`## Operator doubt` for `operator-request`), and the arbiter's stance. The brief parser (`lib/meta/arbiter-task.mjs`),
  the evidence check (`lib/runner/arbiter-evidence.mjs`), the frozen launch input (`lib/runner/arbiter-launch.mjs`),
  the prompt section (`lib/runner/prompts.mjs`), the advisor's blindness list and the rule texts in
  `lib/order-rules/task-document.mjs` all read it, so adding a trigger is one row. The rule catalog may import this
  table only because it imports nothing itself; `tests/order-registry-layout.test.mjs` and
  `tests/order-text-params.test.mjs` copy the catalog with exactly that module.
- **The judged host is the one sessions ran on, named by its transcript** (Plan_66). `lib/host-version.mjs`
  reads the `version` the host writes into its own transcript; `lib/host-observations.mjs` records it once
  per session from the gate, before its dispatcher filter (`state/host-observations.json`).
  `cli/session-hosts.mjs` turns observations into the current host and `otherHost:*` lines for `doctor`
  and `install` (the witness and model rows use the active hosts instead, above); `cli/probe-target.mjs` picks the executable `--probe-contract` measures. Never identify
  the host by `claude` on PATH or by `CLAUDE_CODE_EXECPATH`/`CLAUDE_AGENT_SDK_VERSION`: on 2026-09-25 the
  VS Code extension 2.1.282 ran the sessions beside PATH 2.1.281, and those variables proved inherited by
  every descendant `claude`.
- `live-runs.mjs` is the one answer to "is this run live" the guards ask — the judgment of
  `meta/run-liveness.mjs` plus a fresh heartbeat. `meta/run-state.mjs` deliberately uses the judgment
  without the heartbeat; the comment there says why merging the two broke both.
- `heartbeat.mjs` stamps that a run is *moving*, not that a process exists: a worker outliving its
  Codex kept a repository locked for seven minutes on 2026-08-06. Guards require it; the modules
  that close records or refuse a second writing run do not.
- `no-self-execution.mjs` is the first block of all four agent prompts, rendered through
  `{{CODEX_NO_SELF_EXECUTION}}`. One copy, because a dispatcher that could not start its run once
  did the work itself on the Claude quota.
- `dispatcher-protocol.mjs` renders the shared dispatcher protocol (`{{CODEX_DISPATCHER_PROTOCOL}}`): input, the one
  command, attach, refusals. Its command template and the gate's `canonicalRunCommand` share one assembler in
  `dispatcher-command.mjs` (Plan_63 D11) — four hand-written copies had drifted from the command the gate accepts.
- `kernel-lock.mjs` is the one lock the kernel releases on its holder's death (named pipe on Windows, abstract
  socket on Linux), shared by the install lifecycle lock in `cli/` and `runner/order-claim.mjs`, which admits one paid
  worker per order id: the launcher holds the claim until the worker is registered, `runner/worker-admission.mjs`
  re-takes it before Codex starts (Plan_60 D4). It lives in the home because the runner may not import `cli/`.
- `retention.mjs` owns the list of transport files and the age rule, because `cli/` is not copied
  into the host and the runner could not import the pruning planner otherwise.

Importers name `run-codex.mjs` and `write-meta.mjs`, never a module below them.

