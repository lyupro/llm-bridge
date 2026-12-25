# Codex Dispatchers

This directory contains the package for delegated Codex CLI runs from Claude Code. The dispatcher
passes the task to the runner and returns only the run path and a short status. The full
response, log, worktree snapshots, and the verdict computed from them remain in the artifacts.

## Which agent to choose

| Agent | Access | When to use |
| --- | --- | --- |
| `codex-scout` | `read-only` | Analyze code, find the cause of a failure, gather facts, or answer several technical questions without edits. |
| `codex-build` | `workspace-write` | Implement a change, fix a defect, add tests, or add documentation. Requires an explicit `scope:` in the task-file header. |
| `codex-review` | `read-only` | Get an independent second opinion on a diff after implementation. Checks for defects, not style. |
| `codex-advisor` | `read-only` | Assess whether the listed paths cover a design question, then recommend among unbiased options before implementation. |
| `codex-arbiter` | `read-only` | Get a third opinion in one pass under its own order id. Use `disagreement` with an OK `advise` run that recommends a different option from `## Position`, `irreversible` with no prior runs required, or `operator-request` with an OK `advise` run that may agree and a non-empty `## Operator doubt`. |

### Hard dispatcher boundary

The dispatcher does not perform the order. Its only job is to start a run through
`llm-bridge run` and return its result. Using the package command is a permission contract, not
a style choice: it lets host permission rules match a stable command instead of an expanded
installation-specific path. If the command is missing, fails to start, exits without a
`RUN=`/`ATTACH=` line, or the run cannot start for any other reason, the dispatcher must immediately
return `FAIL — could not start the Codex run: <reason>` and stop.

The dispatcher itself is forbidden from reading code, writing files, or fixing tests in this
situation: otherwise Claude pays for exactly the work that delegation to Codex was meant to move
outside its quota. It must never claim that files were created without a run that actually took
place: no run means no result. `SubagentStop` additionally blocks a response without a run
directory, so this rule is enforced both in text and by an external guard.

`llm-bridge hook <name>` and `llm-bridge run` load the code installed in the brand home, never
the package copy beside the command. `llm-bridge hook --home` answers a JSON protocol line.
Install and update write the short command form only when the command on `PATH` answers that
protocol for this home; otherwise they register path form for every hook. Update also rewrites a
registration using the wrong form, even when it exists. A launcher failure exits 1 rather than 2.
This prevents a repeat of the 2026-09-24 `dev:install` incident, when hook names unknown to the
older global package were registered and every shell call on the machine was refused.

`codex-review` supports the `uncommitted`, `base:<branch>`, and `commit:<sha>` scopes through
`changeset:` in the task-file header. Omit the label to review uncommitted changes. A branch name
or commit id must be non-empty and contain no whitespace. Other values are refused before launch.

## Running

The orchestrator writes the whole order in the task-file header and calls the dispatcher with exactly
one line, `task file: <absolute path>`. The dispatcher prompts render the one command from the same
assembler the order gate uses (Plan_63 D11), without adding order arguments. Shipped agent definitions
must call `llm-bridge run`; exposing the internal runner path breaks host permission matching and
causes an approval prompt for every delegation. The runner accepts only `--agent`, `--task-file` and
`--no-wait`; every other flag is a free refusal, and stdin is not an input channel.
`llm-bridge run --help` prints the installed version's contract for receipts, exit codes, recorded
statuses and repeat behaviour, with a repository snapshot in [docs/run-contract.md](run-contract.md).
Task-file paths
use forward slashes: `$`, doubled backslashes (`\\`) and a final backslash (`\`) are refused because
the shell would rewrite them inside the command's double quotes.

Reconnaissance:

```markdown
order id: order-42
repository: /abs/path/to/repository
slug: auth-flow
effort: medium

## Questions
- Where is the authentication check implemented?
```

```bash
llm-bridge run --agent codex-scout --task-file "/abs/path/to/task.md"
```

One line, absolute path, no free text. The sub-questions live inside that file, under a `Questions`
heading, one Markdown list item each — a host stops applying a permission rule the moment an
argument carries prose with a metacharacter in it.

Only the orderer may start a question in `## Questions` with exactly one marker followed by a space
and question text; the scout cannot set it. `[context-only]` asks about the startup task, instructions,
schema or environment without needing a command. Two honest scouts were failed on 2026-09-22 for
answering that context without a command. `[web-research]` asks about web sources: the run must complete
at least one web search across its resume chain, and each marked answer must cite at least one absolute
HTTP(S) URL whose host those searches returned. If completed searches expose no URLs, any absolute
HTTP(S) URL suffices (`binding: unavailable`). Unmarked questions require repository commands; a question
about both code and the web stays unmarked. Misspelled markers such as `[Context-Only]`, `[context only]`,
`[context_only]`, `[Web-Research]` or `[web research]`, a marker anywhere but the start, no space after it,
or nothing after it is refused before any probe, run folder or quota. After a FAIL whose Action says the
questions were not marked, mark them and send a new order under a new order id; an unchanged retry fails
the same way. For example:

```markdown
## Questions
- [context-only] What instructions were supplied at startup?
- [web-research] What limitations do the published API terms describe?
- Where is the authentication check implemented?
```

Implementation:

The `repository:` label is optional for a task file inside git and, when present, must name an absolute existing directory whose git root is the task file's own worktree.

```markdown
order id: order-42
repository: /abs/path/to/repository
slug: auth-flow
scope: src/auth/**,tests/auth/**
advice: mechanical

Implement the authentication change.

## Verify
npm test
```

```bash
llm-bridge run --agent codex-build --task-file "/abs/path/to/task.md"
```

The verification command lives in the task file too, on one line under a `Verify` heading. An
operator's real check command contained `&&`, which is exactly what unmatches the rule.

Reviewing uncommitted changes:

```text
order id: order-42-review
repository: /abs/path/to/repository
slug: auth-flow-review
changeset: uncommitted

Review the authentication change for defects.
```

```bash
llm-bridge run --agent codex-review --task-file "/abs/path/to/review-task.md"
```

### Design advice before a build

`codex-advisor` runs in two phases. The `scope` phase checks whether the supplied paths
cover the question and records missing paths and predicted risks. The `advise` phase is
available only with a `continue:` grant in the header after an `OK` scope run for the same order; it can continue an
insufficient-but-valid scope result too. The task file has `## Question` for the design question,
`## Options` with at least two unbiased `- id: description` lines with unique ids and no preference
markers, and `## Paths` with repository-relative paths. Optional `decisions: <repository-relative ledger file>`
in each phase's header names the owning plan's decision ledger; phases do not inherit it.
Every `path:line` citation must point to an existing line, and its path must be listed under
`## Paths`, in phase 1's `missing_paths`, or name the declared ledger.
For the deadlines in force on this host, run `llm-bridge guidance budget`.

The scope reply reports `OK` with sufficient or insufficient scope and, for a sufficient scope,
directs the next pass to use `phase: advise` with a `continue:` header grant. It includes `Missing:` when needed, `Predicted risks:`,
and `Essence: llm-bridge report essence <run folder> · Report: ... · Log: ...`. An insufficient scope is still an `OK` run with `sufficient: false`,
not a `LIMIT`. The advise reply contains `OK — recommend <option_id>: Already decided: <state> · <text>`, `Rejected:`,
`Counter:`, `Risks: <confirmed> confirmed · <refuted> refuted · open questions <count> · confidence
<level>`, and `Essence: llm-bridge report essence <run folder> · Report: ... · Log: ...`.
`Already decided:` reports `found <address>`, `not-found (not found in the ledger)`, or
`not-checked (no ledger supplied)`; archived replies may show `legacy result; field absent`
or `unreadable schema; field not checked`. Read a found decision before asking the operator
again; a conflicting recommendation explains the conflict. No supplied ledger gives no
assurance that the question is undecided.

```markdown
order id: order-43
repository: /abs/path/to/repository
phase: scope
slug: architecture-check

## Question
Where should the authentication check live?
## Options
- middleware: Check authentication in middleware.
- handler: Check authentication in each handler.
## Paths
- src/auth/middleware.mjs
- src/auth/handler.mjs
```

```bash
llm-bridge run --agent codex-advisor --task-file "/abs/path/to/advisor-task.md"
```

`--agent` and `--task-file` are required. In the header, `order id:` is required for every agent,
`scope:` for `codex-build`, and `phase:` (`scope` or `advise`) for `codex-advisor` only.
The task file's git worktree determines the repository; optional `repository:` must name an absolute
existing directory whose git root is that same worktree (a subdirectory is allowed). A task file
outside git requires `repository:`; a non-git
directory named by the label is accepted as is. Optional `slug:` defaults to `order id:`.
Optional `effort:` overrides the role profile, with `medium` as the fallback, and is validated before
being passed to Codex. Optional `changeset:` is accepted only by `codex-review` and defaults to `uncommitted`.
`--no-wait` checks an existing run immediately: it returns its ready reply normally, or exit code `4`
when the run is still in progress or no run exists. It never starts a new run and cannot be combined
with a `continue:` or `retry:` grant in the header.

The same sanitizer is applied to the `order id` and an explicit `slug`: characters outside
`A-Za-z0-9._-` are replaced with `-`. If no letter or digit remains in the name afterward, the
runner refuses before creating a directory: an empty name or a name consisting only of separators
and dots cannot be a safe directory name.

### Why `scope:` is required

For `codex-build`, `scope:` is required in the header and contains comma-separated glob patterns relative to
the repository root. The runner refuses before creating a paid call if scope is empty.

<!-- service-folders:begin -->
Pattern format is checked before Codex starts for all agents that accept scope patterns. The
refusal is immediate and free if a pattern cannot match anything: an absolute path or drive path,
backslashes, a `..` segment, a pattern inside a service directory (`.git/`, `.claude/`, `.codex/`,
`.omx/`, `.omc/`, `node_modules/`, which no scope can authorise — the verdict fails every change
there), or a pattern that matches no file in the repository.
<!-- service-folders:end -->

The file list
comes from the repository itself: `git ls-files --cached --others --exclude-standard`, meaning
tracked plus new uncommitted files, excluding ignored files; a directory without git is traversed manually while
skipping `.git` and `node_modules`. Before scope validation moved ahead of execution, such a scope
was discovered only in the verdict—the 2026-08-09 run with an absolute path consumed 18 minutes of
someone else's quota and received `FAIL` for work it had completed.

A file that does not exist yet is declared separately in the header: `scope new: src/new-module.mjs`.
These paths enter scope alongside the others and are exempt only from the existence check; the
label is accepted by `codex-build`, the only agent that creates files; it does not replace required `scope:`.

Every pattern, declared or new, has to be able to match a file: a scope is compared against file paths
and never against directories. A pattern that can only name a directory — a trailing slash, a name that
exists on disk as a directory, or a glob-free name whose last segment has no extension — is refused
before the run with the spelling that works (`muse/scripts/**`). The exemption for new paths was the
hole: declaring `muse/scripts` as a new-file scope passed validation, then authorised one file that would never exist
while every file created inside the folder counted as a stray, and the 2026-09-19 run was failed after
ten minutes of finished work.

<!-- service-folders:begin -->
Scope is more than an instruction in the prompt. Before and after the run, the runner snapshots
the tree, computes the paths actually touched, and ends the run with `FAIL` if a path is not
covered by any pattern. Service directories `.git/`, `.claude/`, `.codex/`, `.omx/`, `.omc/`,
and `node_modules/` cannot be allowed through scope.
<!-- service-folders:end -->

Paths classified by configuration as
environment changes are excluded from this check and recorded separately in the report.

### Why `codex-build` declares an outcome

The `codex-build` response contains the required `outcome` field: `done` means the ordered work
was completed; `fail` means it was not completed for any reason. The runner does not know the
order's intent and therefore cannot distinguish “there was nothing to fix” from “the work could
not be done”: a 2026-08-04 run asked to fix a function in a missing module returned `OK` with an
empty tree and a green verification. A declared `fail` produces `FAIL` with the reason from
`summary`; a declared `done` proves nothing—the tree, scope, and report consistency are still
checked as before. Details and check order are in [verdict.md](verdict.md). `codex-scout` and
`codex-review` do not have this field: their outcome is expressed by subquestion coverage and a
verdict with findings. `codex-advisor` reports its phase-specific scope assessment or recommendation.

### Repeated runs and grants

A chain is all runs of one repository that match by `slug`, header-free task-body fingerprint, or order label.
If `slug:` is omitted, a new slug comes from `order id:`, so different orders do not inherit
the agent's generic name. If such a chain already exists, a new run without a `continue:` or `retry:` header grant does not
create a new directory or spend quota: an ordinary repeat attaches to the existing response or
wait. This protects against accidental repetition.

If another launcher or worker holds the claim for this project run store and exact order id, the
invocation waits up to 60 seconds. A claim that stays busy is a free refusal with exit code `1`, naming
what the holder answered (or that it did not answer): no run folder is created and no quota is spent.
Repeat the same command later; it attaches to that run instead of starting another one.

Directories created before this rule with a generic slug such as `build` are not renamed: the
chain still finds them by the stored order label or task fingerprint.

Authorize another pass with an orchestrator grant in the task-file header: `continue:` authorizes the
next pass, and `retry:` repeats a failed pass. The runner reads the grant directly from the header;
the dispatcher never adds anything to the command. `follow-up.md` starts with this
build-continuation header, a blank line, and the task body:

```text
order id: order-42
repository: /abs/path/to/repository
slug: auth-flow
scope: src/auth/**,tests/auth/**
continue: 2026-08-05_092913_auth-flow — LIMIT at step 3, tests unwritten
advice: mechanical

Complete step 3 and write the remaining authentication tests.
```

```bash
llm-bridge run --agent codex-build --task-file "/abs/path/to/follow-up.md"
```

The header contains consecutive lowercase `label: value` lines starting at the task's first line,
with no leading blank line; one initial BOM is ignored. The registry is `src/home/lib/order-schema.mjs`:
`order id:` is required for all agents; `scope:` is required and `scope new:` is optional for build
only; `phase:` is required for advisor only. `continue:` and `retry:` are conditional grants for all
agents; `resume:` is accepted by read-only `codex-scout`, `codex-review` and `codex-advisor`.
Optional `slug:`, `effort:` and `repository:` apply to all agents; `changeset:` is review-only.
`advice:` and optional `mcp:` are build-only. Name personal MCP servers in `mcp:` to keep them available for that build.
Labels may appear in any order. Separate the last header line from the body with a blank line
(whitespace-only is allowed). Values must be non-empty and single-line. A missing separator,
a duplicate label or multiple grants are refused before any run folder or quota.
A build task requires `advice:` in this header: `mechanical`, `revert`, `docs-only`, `test-only`, or
an absolute path to an existing `OK` advisor `advise` run.

Each grant names a bare run folder (`[A-Za-z0-9._-]+`, excluding `.` and `..`), followed by `—`
and a non-placeholder reason. An invalid folder name or missing reason is a free refusal. Form
validation does not depend on whether the directory exists: the runner does not silently correct
a mistyped name, but refuses with the latest run's name, status, and reason, plus a ready-made line
for another attempt. Below the header, a known label, decorated or not, followed by a bare folder
name with or without a reason, or by an advice value, is refused for free with its line number and
repair: move it into the header with the exact lowercase spelling, or quote an example with `>` or
reword it inside a sentence. Code fences do not exempt such lines. Other prose that merely starts
with a label remains task text. These rules apply to `--task-file`; the producer's
`order-gate.mjs` hook applies the same refusal.

On a safe `attach`, the first line is `ATTACH=<directory> order-id=<id> started=<time>[ run-id=<id>]`.
The optional `run-id` appears only when the attempt has a recorded ID and supplies the `<runId>` for
`llm-bridge runs show`. For a saved reply, the next line says that it printed the answer from the
previous run and no new work was started. For a live run, it says the run is already in progress,
no new work was started, and this invocation is waiting for its verdict.

An order id names one task. When the id already belongs to a run whose task-body hash differs, the runner
refuses with exit code `2` before printing anything from that run: it names the folder that owns the
id, its slug and start time. Use a new `order id:` for a new task, or a `continue:`, `retry:` or
`resume:` grant for another pass of the same order. The refusal exists
because on 2026-08-15 a run ordered
under the previous run's id was answered with that run's `OK`, its file list and its suite, over a
worktree where nothing had been done.

Each grant is single-use: it names the latest run in the chain, and its execution appends a later
one. Repeating an identical granted command attaches to the run it already started.

`retry: <failed run> — <reason>` in the header repeats a `FAIL` or `CAPACITY` pass
once under that grant. The named run must be the last of its chain, have a finished verdict and a
worker proven dead, and match the order id, agent, and phase. The new run records `retry_of` and
does not spend another continuation of the order; an unrecognized verdict requires a new order.
An `advise` retry carries the original `OK`
scope. Its reply shows `Attempt: N of this pass — retry of <run>`. A saved non-OK reply returned by
attach ends with grant guidance. An ordinary failure with an order id can carry a ready `retry:`
line. After a first CAPACITY, wait or change the role's model with `/llm-bridge:model` and grant
retry. After a capacity-then-silence FAIL, the next pass must order a different known model
from the one recorded for the failed pass. The gate checks the immediate retry predecessor for
either overload outcome. Two consecutive overloads of the same order bar another retry.
A recorded predecessor without a readable verdict also bars retry. Use a new order id after
either refusal.
Details and all refusals are in
[run-lifecycle.md](run-lifecycle.md).

`resume: <failed run> — <reason>` continues a failed read-only pass in its existing Codex thread,
with its frozen task, schema and profile; it does not authorize the next pass. It is accepted by
`codex-scout`, `codex-review` and `codex-advisor`, including advisor `advise`.
A CAPACITY run is not eligible: the grant blocker is `capacity`, since resume reuses the old model.
The recorded grant is decided only by `grantBlockers` (policy version 1): an eligible failed run
records `grant: { allowed: true, policy_version: 1, blocking_reasons: [] }`. Its FAIL reply renders
`grant allowed` without empty parentheses and, when the order id is recorded, prints a ready
`resume:` line immediately after `Continuation:`. A writer role remains blocked by
`writer-role-not-approved`. Continuation eligibility is version 3; the grant policy remains
version 1. Automatic blockers are computed from the run's frozen recovery policy in this order:
`recovery-policy-missing` for a null, absent or non-object policy (skip the next three checks);
otherwise `recovery-not-enabled` when `enabled !== true`, `recovery-brake-off` when
`brake.value === 'off'`, then `recovery-budget-unconfigured` unless `budget_ms` is a positive
integer. Next comes `recovery-attempt-spent` for a non-empty string `resumed_from`, even
without a policy: E15 allows one automatic attempt per stalled pass.

The existing factual blockers follow in order: `result-present`, `limit`, `unavailable` or `capacity`,
`writer-role-not-approved`, `thread-unavailable`, `session-evidence-<state>`, then
`command-in-flight` or `command-evidence-unknown`. Finally come `threshold-unconfigured`,
`not-silent-stall`, and `process-tree-stop-unverified`, when applicable. `not-silent-stall`
is omitted for `evidence-unknown`, `silence-unclassified`, and `silent-stall-candidate`.
Any other kind left with no blocker gets `stall-not-established`, so automatic eligibility
means `silent-stall-candidate` with an empty blocker list.
Plan_80 S3 and two live `resume:` acceptances verified the read-only resume contract;
there is no resume-contract blocker. These assessments start no continuation
and change no verdict text; the ready line remains an instruction for the orchestrator.

When reconciling the builder's report, the runner considers accumulated changes from the state
before the chain's first run through the state after the current one. A continuation can therefore
honestly receive `OK` even if the needed edits were already made by an earlier pass. In `meta.json`,
this is marked by the `carried_from_earlier_run` field.

## Why an interrupted call does not lose the run

The runner consists of two processes:

- launcher checks arguments and the environment, creates the directory, and starts worker;
- detached worker invokes Codex, writes post-run snapshots, computes the verdict, and creates the response.

Launcher prints `RUN=<path> order-id=<id>[ run-id=<id>]` and waits for `reply.txt`.
The optional `run-id` appears only when the attempt has a recorded ID and supplies the `<runId>` for
`llm-bridge runs show`. Interrupting the launcher does not interrupt the worker during normal process
termination or a timeout in the calling shell. Worker does not depend on the dispatcher's stdout and
closes the run with artifacts itself. Killing the entire process
tree can terminate both halves; the next run will mark the remaining unclosed run as `abandoned`.

## Artifacts

Run records use a trimmed, non-empty `LLM_BRIDGE_RUNS_ROOT`; otherwise they use
`~/.lyupro/.llm-bridge/runs/` after a move or if `~/.claude/codex-runs/` is absent, and the old
folder while a move is pending. Retired-root paths are refused before opening or creating
anything, naming the new equivalent without remapping or spending quota. `llm-bridge runs move
[--dry-run]` refuses live runs, copies and SHA-256-verifies every record, imports the old
repository's `codex-runs` git history, writes `state/runs-root.json` last, and offers old-folder
removal only after every file has an identical copy. Finished runs autocommit their own folder and
project marker only when the repository top is the store or package home, never a foreign
repository; commit failure leaves the verdict unchanged.

A new run directory uses `<artifact root>/<project directory>/<date_time>.rid1_<slug>/`.
Older runs use `<artifact root>/<project directory>/<date_time>_<slug>/`.
See [Artifact formats](artifact-formats.md#run-idjson) for why the folder carries the marker.

The project directory is named after the repository directory and marked by a `.project.json`
file containing that repository's full path. The marker exists because a directory name does not
identify a project: two different repositories both named `api` would write into one directory and
mix history—run chains, the parallel `codex-build` lock, and usage accounting would read each
other's runs as their own. A taken name sends the second repository to `api-2`, `api-3`.

Directories created before the marker existed are adopted by the `repo` field in their own runs'
`status.json`—no existing archive moves. If such a directory contains runs from two repositories,
it belongs to the one that ran there first; the second gets a suffixed name.

Paths are compared in normalized form: forward slashes, no trailing slash, and case-insensitive on
Windows. Symlinks and junctions are not resolved—`realpath` on Windows returns `\\?\` and UNC
forms, creating a new class of mismatches instead of solving the old one.

Main files:

| File | Purpose |
| --- | --- |
| `status.json` | Current process state and final status. Created first. |
| `task.md` | The verbatim task, computed constraints, and instructions for the selected agent. |
| `schema.json` | JSON Schema for the Codex response. |
| `worker.json` | Immutable order passed from launcher to worker. |
| `env.json` | Effective `hooks`, `plugins`, `environmentPaths`, and `environmentNewFilePaths` settings for this run. |
| `events.jsonl` | Codex CLI event stream under `--json`. It—and only it—determines quota exhaustion, usage, and the session identifier. Human-readable through `llm-bridge read <run>`. |
| `stderr.log` | What the CLI said outside the protocol: panics, rejection of an unknown flag, execpolicy refusals. It is not normally empty—a live probe on 2026-08-05 found 488 bytes there in a healthy run. |
| `result.json` | Structured scout or build response. |
| `review.json` | Structured review response. |
| `report.md` | Report extracted from scout or build answers or rendered from arbiter, advisor `advise`, or review answers. An attested arbiter probe companion is cited by SHA-256 here. |
| `probes.md` | Full probe blocks for an OK arbiter run with probes when companion publication succeeds. Transport cleanup retains it with `report.md`. |
| `meta.json` | Verdict, reason, token accounting, environment, and environment changes. |
| `reply.txt` | Short response to the dispatcher; worker writes it last. |

For scout, `questions.json` holds an array of `{ id, text, kind }`; for review and build, `scope.txt`;
build also creates `head-*`, `git-*`, `state-*`, `diff.stat`, `flags-baseline.json`, `flags.txt`, and
`flags-coverage.txt` artifacts.

### Inspecting the run store

```bash
llm-bridge projects              # projects: runs, size, usage, live now, latest
llm-bridge projects llm-bridge # runs for one project: agent, verdict, tokens, size
llm-bridge projects --json       # same for a machine
llm-bridge runs show <project> <runId> --json # the sealed final record of one attempt
llm-bridge read <run>             # progress of one run from its events
llm-bridge report export <run> <path> # copy an attested report into its repository, even after transport pruning
llm-bridge report reconstruct <absolute run folder> <path> # render an unattested copy from the saved answer
llm-bridge report essence <absolute run folder> # read the decision and key evidence in at most 8 KB
```

Read the essence first and open the detailed report for unresolved points. Essence reads the named
run's recorded verdict and structured answer, including recorded question order for scouts. It caps
the complete output at 8192 UTF-8 bytes. A recorded answer digest must match. The output flags older
records without a digest and reports omissions when fields exceed the budget. An unsuccessful verdict
still shows its recorded reason. If the answer is missing, the command refuses and points to the
detailed report when available.

Reconstruction serves OK scout, advisor `advise` and review runs without a recorded report hash.
It works after transport pruning and uses the same destination rules as export. New verdicts for
these runs record `answer_sha256`, the digest of the bytes used to decide the verdict. The reconstructed
report states whether its source matched that digest or came from a run that did not record one.

Export accepts an OK `codex-arbiter`, `codex-scout`, `codex-advisor` (`advise`) or `codex-review`
run with a verified report hash. The destination must be a Markdown path inside the recorded
repository and outside the run folder. Export keeps an identical existing file and immediately
refuses different bytes, including a partial copy. Creating a new copy requires hard-link support
on the destination volume.
For arbiter runs with a probe digest, export verifies both files and checks both destinations
before publishing `<path>.probes.md` first and `<path>.md` last. A retry can reuse an identical
companion left by an interrupted export.

The “live now” column is computed by the same module used by the response guard and worktree lock—
the package's single answer to whether a run is currently active. A directory with unreadable
artifacts still gets a row: an inventory that hides broken data is useless precisely when it is
needed. A row without a verdict shows what closing the run would write—the judge's `abandoned` for a
dead or foreign process, `unverified` when its end cannot be proven—rather than the raw `running` a
dead run keeps in its `status.json` forever. A run without usage accounting does not zero the
project total—known values are counted.

Each run row in `llm-bridge projects <project> --json` includes `path`, the absolute run folder,
alongside its `run` name. Use that address to read artifacts rather than deriving the run root
from the package's installation directory; the store may be elsewhere.

Under row protocol `2`, each run row also carries `schema` (always `1`), `runId`, `orderId`,
`lifecycle`, `outcome`, `outcomeReason`, `endCause`, and `repositoryIdentity`. With a valid stored
settlement, the seven attempt fields come from the same record that `llm-bridge runs show` prints.
Otherwise, they are derived from the available evidence in the run folder. A sealed row's `order_id` is the order
from that record, and `--order` uses it to select sealed rows. If the package and installed home
use different row protocols, the command prints `Run llm-bridge update`.

`llm-bridge runs show` prints the stored `settlement.json` (version 1 or 2) byte for byte.
It exits 1 if the project is unknown, no folder has that `runId`, two or more folders share
the `runId`, the attempt has yet to be sealed, or the record is invalid.

### Checking advice

```bash
llm-bridge advice check mechanical
llm-bridge advice check "/absolute/path/to/project/advice-run" --json
```

Another project's gate can call this command instead of implementing its own acceptance rule.
It accepts exactly one value after `check`, optionally `--json`, and never writes, moves or
prunes anything. The command loads `lib/advice-check.mjs` from the installed brand home
(`LLM_BRIDGE_HOME`, otherwise `~/.lyupro/.llm-bridge/`), just like `run` (Plan_62 D17).
There is no fallback to the package's `src/home` copy. Only that shared function decides whether
a value is acceptable: the CLI adds argument parsing and presentation.

Without `--json`, one short line names validity, the reason and the run folder when known.
With `--json`, stdout contains exactly one JSON object, even on exit 2. All eight fields are
always present; unknown values are `null`:

```json
{"schema_version":1,"ok":true,"kind":"run","reason":"valid-run","run":"/runs/project/advice-run","project":"project","phase":"advise","verdict":"OK"}
```

This JSON shape is a stable public contract. `ok` is `true` (exit 0), `false` (exit 1), or `null`
(exit 2); `kind` is `label`, `run`, `unknown`, or `null`. `run` is the supplied absolute folder
path, `project` its parent folder's name, and `phase` and `verdict` come from `meta.json` when
available. Renaming or removing a field, or introducing a new `schema_version`, is a breaking
change and must be recorded in CHANGELOG. Consumers should fail loudly on an unknown version.

| Reason | Exit | Meaning |
| --- | --- | --- |
| `bridge-label` | 0 | A shared bridge label: `mechanical`, `revert`, `docs-only`, or `test-only`. |
| `valid-run` | 0 | Metadata identifies an `OK` `codex-advisor` run in phase `advise`. |
| `not-bridge-value` | 1 | Neither a bridge label nor an absolute run path; includes plan labels such as `operator-preference`. |
| `retired-root` | 1 | The path is under a retired run root (Plan_77 D6). |
| `not-found` | 1 | The folder does not exist. |
| `not-directory` | 1 | The path exists but is not a folder. |
| `meta-missing` | 1 | The folder has no `meta.json`. |
| `meta-invalid` | 1 | Metadata is invalid JSON or is not an object. |
| `wrong-agent` | 1 | Metadata does not name `codex-advisor`. |
| `wrong-phase` | 1 | Metadata does not name phase `advise`. |
| `wrong-verdict` | 1 | Metadata does not name status `OK`. |
| `invalid-call` | 2 | Missing/unknown subcommand, missing/extra value, or an unknown/repeated flag; stderr has a one-line usage error. |
| `unreadable` | 2 | The shared check cannot read the path, metadata, or run-root environment. |
| `environment-error` | 2 | The installed check is missing, fails to load, or throws while checking. |

Plan_68 D4 also reserved `invalid-path` (exit 1); the current shared function does not emit it.
The CLI does not add a path rule of its own.

There is no `pruned` reason: age-based cleanup removes transport but keeps `meta.json`, so a
cleaned advice stays valid. `prune --purge` removes the folder; the check then returns
`not-found`, without guessing whether the folder was removed or never existed.

### Cleaning the store

```bash
llm-bridge prune <project> <run>            # remove transport weight from one run
llm-bridge prune <project> <run> --purge    # remove the entire run directory
llm-bridge prune <project>                  # remove weight from runs older than the home retention age
llm-bridge prune <project> --purge          # refused until prune and registration share a project lock
llm-bridge prune --all-projects             # remove weight everywhere; forbidden with --purge
```

Gentle cleanup removes **transport only**—`events.jsonl`, `stderr.log`, and the archived `raw.log`.
Accounting (`meta.json`), the report, the result, and tree snapshots remain: afterward the chain
of passes is still counted and the run's work can still be reviewed.

There are three barriers before deletion, and no flag bypasses any of them:

- **without `-f` / `--force`, nothing is deleted**—the command prints a plan and the line that
  executes it; plan and execution come from one function, so they cannot diverge;
- **a Yes/No confirmation for every deleting step** on top of the flag: the flag says “I know what
  I am doing,” the question says “right now and exactly this”;
- **no terminal means no deletion.** An agent runs commands without a TTY, and there is
  intentionally no bypass flag: that would be the very loophole being closed.

Age (`--older-than 30d`, `12h`, `2026-07-01`) is read **from the directory name**: a copied or
restored directory lies about its date in the file system, but its name does not. For broad
gentle cleanup, the selected home's validated `retention.days` supplies the default age
(90 days by default). If retention is disabled, pass `--older-than` to choose an age explicitly.
Named runs, including named-run purge, have no implicit age filter.

Prune shares one snapshot of worker start times between planning and confirmation, launching at most
one identity command when signal and heartbeat checks need more evidence. Confirmed cleanup rechecks
each target and keeps it when its worker record changed or identity remains uncertain.

The gentle `prune` plan and report list each protected run that cleanup skipped, with its reason.
With `--json`, the `protected` field appears only when the list is non-empty. Named-run
purge is refused if the deletion footprint contains a protected attempt or cannot be fully inspected
(see [Cleanup protection](run-lifecycle.md#cleanup-protection)).

After confirmation, `prune` reconciles the active live catalog before deleting anything. It leaves
listed runs intact and refuses deletion when it cannot establish catalog coverage. Let listed runs
finish, use `llm-bridge doctor` to check catalog coverage, and run `llm-bridge update` if prune
reports an incompatible or missing catalog API before retrying.

### Automatic cleanup

The default `retention` block in `config.json` (a host file, untouched by updates) is shown below.

```json
"retention": { "enabled": true, "days": 90 }
```

Before creating a new run directory, the runner removes transport from its runs older than the
specified period. **Automation can do exactly one thing—remove weight:** it has no code at all that
could delete `meta.json` or a directory. This is not a disabled setting but an absent capability;
it cannot be enabled by mistake. Live runs are never touched, and any cleanup failure is swallowed—
cleanup that can prevent a run is worse than a full disk.

Deletion is closed to agents by two barriers: the command refuses to work without a terminal, and
the `prune-guard.mjs` hook (`PreToolUse`, `Bash|PowerShell`) rejects the call before the deleting
process is even created. Your own terminal does not pass through the hook—`prune` works normally
there. The guard does not affect `git prune` or `npm prune`.

When triggered, automatic cleanup adds a line like
`Retention: freed 41.2 MB from 12 runs older than 90 days` to the dispatcher's short response —
every response of that run, whatever the verdict, including a runner failure. The
event is rare, and silence about it would cost more than the line: someone who does not understand
where the files went starts looking for a failure. Both `install` and `doctor` also warn about
enabled cleanup—an installer that silently introduces deleting behavior is a surprise, not a
convenience.

## Shell command permissions

Optional rules for `llm-bridge` commands can be enabled separately from installation:

```bash
llm-bridge permissions
llm-bridge permissions add
llm-bridge permissions remove
```

Without an argument, the command shows the ruleset state: `installed`, `partially installed`, or
`absent`. `add` writes rules for the installed `llm-bridge` command only, with an `allow` for the
command, a `deny` for `prune`, and an `ask` for `model speed` in both Bash and PowerShell. `remove`
removes the exact active strings from `allow`, `deny`, and `ask` in the selected host's
`settings.json`. The same `--scope` and `--host` options as for `install` are available.

The old relative `node bin/llm-bridge.mjs` rules are retired. `uninstall` removes the active rules
and retires each historical rule from its original list in the selected settings file. A historical
allow that the operator moved into `ask` stays there.

`llm-bridge doctor` exits 1 when a retired rule is present in its original list. The `permissions`
row names the settings file, list, and rule. Run `llm-bridge update` with the same `--scope` and
`--host` options used for doctor. Missing active rules remain a warning. The read-only
`llm-bridge settings export` shows active rules under `permissions` and retired list-and-rule pairs
under `retired.entries`.

## Environment configuration

`config.json` controls the delegated Codex environment. By default, `hooks` and `plugins` are
disabled: the runner passes `--disable hooks --disable plugins`. The switches can be viewed or
changed without manual editing:

```bash
node ~/.lyupro/.llm-bridge/lib/run-config.mjs
node ~/.lyupro/.llm-bridge/lib/run-config.mjs plugins on
node ~/.lyupro/.llm-bridge/lib/run-config.mjs hooks off
node ~/.lyupro/.llm-bridge/lib/run-config.mjs reset
```

`models` determines what each role runs on: an object with `scout`, `build`, `review`, and
`advisor` keys, each containing optional `model` and `effort`. Use
`llm-bridge model set <role> <model> [effort]` to configure it; the pair is checked against that
model's entry in the live catalogue before writing. `llm-bridge model unset <role>` returns the
role to whatever Codex chooses. A configured model reaches `codex exec` through the `-m` flag, while reasoning depth is chosen in
this order: the header's explicit `effort:`, then the role profile, then `medium`. Reading the
config and parsing `effort:` validate the depth locally: that path
runs at the start of every delegated run and must not wait on the network, and Codex refuses an
unusable depth in its own words. An empty or missing profile means “Codex decides”; model
identifiers live only here and do not appear in code.

```json
{
  "models": {
    "build": { "model": "gpt-5.6-luna", "effort": "max" },
    "advisor": { "effort": "high" }
  }
}
```

The `config.json` file belongs to the host, not the package: the installer creates it once
with default values and never touches it again—not during `install --force`, `update`, or
`uninstall`. Configured profiles survive package updates.

`settlementMarking` is a boolean registration setting in the home `config.json`, separate from
the Codex `--disable` switches. New homes seed it to `false`, and an absent key also means off.
A non-boolean value refuses the attempt before its run folder is created. The runner reads the
setting afresh before creating the folder for each new launch and each automatic recovery child.

Leave it off until the operator enables it after the live checklist. Marking also requires a
Windows named pipe or a Linux abstract socket for locking, plus hard-link support on the run
volume (OW-098 D23). If the host or volume is unsupported, the attempt is registered unmarked.
See [Artifact Formats](artifact-formats.md#run-registrationjson) for the files a marked attempt
writes and [Turning settlement marking on and off](run-lifecycle.md#turning-settlement-marking-on-and-off)
for rollout and rollback.

The file a run reads is always the host one. `src/home/lib/brand-home.mjs` is the single resolver of
that path—`LLM_BRIDGE_HOME` when set, otherwise `~/.lyupro/.llm-bridge/`—and both the CLI and the
runner ask it rather than deriving a path of their own. Until 2026-08-26 the runner built the path
from its own module directory and therefore read the copy shipped inside the package: a model and an
effort pinned in the host file never reached a single run, `env.json` recorded `"models": {}`, and
`doctor` kept confirming the setting because the CLI resolved the path correctly. Printing the state
(`node ~/.lyupro/.llm-bridge/lib/run-config.mjs`) now names the file together with where the path
came from, and `tests/run-config-reaches-the-run.test.mjs` fails if a configured profile stops
reaching the assembled Codex command line.

The same installer places restrictions for delegated runs: `llm-bridge.rules` goes into
`$CODEX_HOME/rules/` (by default `~/.codex/rules/`) and prohibits Codex commands that change the
repository's history, branches, and index. The operator's personal `default.rules` is not changed:
Codex reads the entire directory and applies the strictest matching decision. `llm-bridge update`
updates it; [doctor diagnostics](#installation-into-another-claude-code-configuration) report its
integrity and ownership separately.

Beside the file, `.llm-bridge-rules.json` is a version-2 index: `records` contains absolute paths
of installation records (`.installed.json`), and `legacy` keeps version-1 host strings as hints.
Version-1 indexes are read as legacy hints; ownership comes only from each record's `owners` and
their `rules` fields, never from a string count. Optional `retained` entries hold an absolute
rules-file path and its installation SHA-256 fingerprint when the file stays after its last owner
leaves. They prove installation history, not ownership; a fresh departure-time hash or the current
package cannot replace that evidence. [Uninstall](#uninstall-and-purge) uses it for later cleanup.

`install`, `update` and `uninstall` (including purge) take the home's lifecycle lock first,
then the lock of the physical rules directory, holding it through publication or rules-file
removal. Uninstall does not create a missing rules directory. The lock is never taken over by
age. For its fallback file, `.llm-bridge-rules.lock`, inspect with `llm-bridge unlock --rules`;
`llm-bridge unlock --rules --clear` clears only a verified dead holder, refusing live, foreign
or unverified holders. Kernel-managed locks need no clearing. `CODEX_HOME` selects this target,
not `--host` or the package home. Dry runs take neither lock.

For changes to the installed image or hooks, install/update publish a per-host `pending` mark
in the installation record after both locks and before their side effects. Each mark stores the
command, host root and start time. A completing publish clears only that host's mark; owner
synchronization and another host's successful install/update preserve it. Another host's mark
makes that home's rules ownership unknown, but does not prevent this host from installing or
updating. Recovery is reported in the
[doctor diagnostics](#installation-into-another-claude-code-configuration).

The package's own files—hooks, runner, `config.json`, `conventions.md`, and the installation
record—live in the branded `~/.lyupro/.llm-bridge/` directory. Its location is overridden by
`LLM_BRIDGE_HOME`, just as the Codex directory location is overridden by `CODEX_HOME`. The
variable exists primarily for tests and installation on an isolated host: the operator's home path
must not enter tests or configuration. `LLM_BRIDGE_CWD` exists for the same reason and names the
directory `update` treats as the operator's own, so a test can place a checkout somewhere other
than the process it runs in; unset, the working directory is used. Exactly what Claude Code reads
only from its own directories remains in `~/.claude`: agent files, slash commands, the rules core, and hook
registration in `settings.json`.

A delegated run does not create subagents: the runner passes `-c agents.enabled=false`, so
multi-agent tools are unavailable to the executor. Otherwise their edits would enter the tree
snapshot as work by the run itself, bypassing the scope check by which it is judged.

`budgets` sets run time limits in minutes by role. Single-phase roles accept a positive number; `advisor`
requires a phase map, and partial maps override only the named phases while retaining the defaults.
A bare number for `advisor` is refused. An empty field is a configuration error, not an absent
value. When the limit expires, worker kills Codex together with its entire process tree, records the kill in `status.json` through the `stopped_on_deadline` field (the verdict
judges the field written by the runner, not text to which Codex also writes), and closes the
directory with a normal verdict—`FAIL` with a deadline reason. The limit makes “for hours”
impossible by construction. In past runs, the project's longest legitimate run took about twenty
minutes, and healthy advise passes ran up to about 25 minutes (Plan_80 E32).
The arbiter's single pass uses the same package-default budget as `advise`, shown below.

These are the package defaults; `llm-bridge guidance budget` prints the values in force on this host with their source (package or host config).
<!-- budget-defaults:begin -->
```json
{
  "budgets": {
    "scout": 15,
    "build": 25,
    "review": 20,
    "advisor": { "scope": 10, "advise": 35 },
    "arbiter": 35
  }
}
```
<!-- budget-defaults:end -->

`answerLanguage` is the language in which the run responds: `answer`, `report_markdown`, and text
fields in `result.json`. The default is `English`, regardless of the task language; the key is set
in `config.json` as a non-empty string, and an empty string is rejected when read. Without it,
the model chose the language—an English order came back in Russian, and one project's artifacts
ended up in two languages.

`environmentPaths` is a list of glob patterns for paths changed during a run by surrounding
tooling rather than Codex itself. Such changes do not participate in scope validation or report-to-
tree consistency checks, but remain visible in `meta.json.environment_changes` and the short
response. The list is edited directly in `config.json`; it is not a switch. Invalid JSON, an
unknown key, or a value of the wrong type stops the run without spending quota.

If the key is absent, seven default patterns apply:

```json
[
  ".omc/**",
  ".claude/settings.local.json",
  "mcp-needs-auth-cache.json",
  "plugins/installed_plugins.json",
  "plugins/known_marketplaces.json",
  "plugins/plugin-directory-cache-v2.json",
  "plugins/store/cc-plugin-agents-md_builtin-*.json"
]
```

An empty list explicitly means that no path is considered an environment change.

`environmentNewFilePaths` is a separate list of glob patterns for newly arriving files. A matching
path is excluded from work only when validated snapshots show it absent before the compared pair and
present after it as a new untracked file with a hash, and the order's scope does not match it. Editing
or deleting an existing file stays work, as does creating a file named by the order's scope. These
exclusions remain visible in `meta.json.environment_changes`.

If the key is absent, two default patterns apply:

```json
[
  "!Docs/prompts/*/incoming/*.md",
  "docs/prompts/*/incoming/*.md"
]
```

Edit `environmentNewFilePaths` directly in `config.json`; an empty list replaces the defaults and
disables this new-file exemption. Each run records the effective list in its own `env.json`; an old
run without the key uses an empty list when recomputed.

## Rules core, guidance and load witness

`src/claude/rules/core.md` is copied to the host's `rules/llm-bridge/core.md`: user scope is
`~/.claude/rules/llm-bridge/core.md`, project scope is `<project>/.claude/rules/llm-bridge/core.md`.
Claude Code always loads this core because it has no `paths` frontmatter. It stays within
`CORE_CHARACTER_CEILING` (2,400 characters), keeping the delegation contract in every session
without loading all the detailed guidance. This is Claude Code's rules folder; the Codex
execpolicy file `llm-bridge.rules` described above is a separate restriction on commands.

Before the first task file, the core routes the orchestrator to `llm-bridge guidance order-start`, including
the normal advisor scope and advise sequence. Reuse it while it remains in context and reread it after
compaction or a package update. Derive the file boundary for every assignment. Read
`llm-bridge guidance order-next` before a repeat. The complete rules remain available under
`llm-bridge guidance order`, and `llm-bridge guidance` lists all topics.
A topic renders the installed `<home>/guidance/<topic>.md`, copied from
`src/home/guidance/`, rather than the clone's copy. The 2026-08-26 seeded-config incident showed
why a command must read the host's actual installation. Unknown topics or more than one argument
exit 2; an unreadable topic file exits 1, names the file and asks for `llm-bridge update`.
On failure, the orchestrator stops and shows the output rather than guessing the contract.

The `load-witness` hook observes `InstructionsLoaded` events with `load_reason: session_start`
for the core and saves their paths and hashes in `<home>/state/load-witness.json`. It never
refuses a host action. On 2026-10-10 the event arrived before the transcript existed, so the
hook saves evidence immediately and `doctor` resolves the host version later from that exact
session's transcript, not from `PATH`, `memory_type` or an entrypoint label.
The witness's session list also feeds `doctor`'s `sessionAgents` row, so dispatcher-loading
evidence is checked against the same recorded sessions.

`doctor` prints `claudeRulesLoad:<host version>` as `ok` only when the latest load at this
owner's exact core path matches the current package hash in a session of that version. A newer
different hash makes an older match stale. Without usable matching evidence (including when
the transcript is pending), or when the latest core's hash was skipped as oversized, it is
`warn`, never `fail`; open a new Claude Code session and rerun `llm-bridge doctor`.
A missing installation, unreadable witness or no known
version produces a general `claudeRulesLoad` warning. The [artifact format](artifact-formats.md#stateload-witnessjson)
describes the bounded read and saved fields. Installation health and witnessed loading answer
different questions: lost hook evidence cannot prove that the host failed to load the core.

## Convention bundle

Project rules reached a run only when the orchestrator remembered to write “read CLAUDE.md” in
the task. If it forgot, the run worked without rules, and acceptance caught the same class of
violations for six consecutive passes. The bundle is now pasted into every run's `task.md` as a
separate `## Conventions` section, in two layers:

- `~/.lyupro/.llm-bridge/conventions.md`—the host-wide bundle. The file is **seeded**: the
  installer places it once and never touches it again, like `config.json`. The operator edits
  it without a package release.
- `.codex-conventions.md` at the repository root—an optional layer for project-specific rules.
  It travels with the project; if the file is absent, the layer is silently skipped.

If both are absent, the task has no section at all, and that is not an error. An empty (or
whitespace-only) layer file also produces no section: an empty bundle in the artifact would read
as “rules were provided and ignored.” `doctor` warns about an empty file with
`conventions: … (found but empty)`.

The text is explicitly **pasted**, not mentioned by a link: “read file X” is a hope, and the run
is free not to read it. This follows the same contract as enumerating required inputs. The side
effect is useful in its own right: a month later, `task.md` shows which rules governed the run.

The whole `CLAUDE.md` is intentionally not pasted—more than half of it concerns Telegram, backups,
releases, and UI, none of which relates to a Codex run: extra text in every task is not free and
dilutes what actually must be followed.

## Dispatcher gate

The gate is registered for `PreToolUse` on the shell tools and `SubagentHandback`, and for
`PostToolUse` and `PostToolUseFailure` on the shell tools. It acts only for the four dispatcher
agent types. The first conversation message of the dispatcher's own transcript is the caller's order verbatim (service records the host writes before it are skipped, OW-136); the
gate derives exactly one `llm-bridge run …` command from it and permits only that command,
byte for byte. Every other tool call is refused with the command quoted in the refusal. Repeating
the command attaches to the same run, so a dispatcher never needs `--no-wait`. The runner's own
stdout replaces the handback. A handback without a runner call is refused once with the command,
then replaced by `FAIL — dispatcher did not delegate`; after a delivered handback every tool call,
including the runner command, is refused. This closes the 2026-09-17..24 TradeForge incident, when
a dispatcher returned its own words and a second writer started in the same tree.

## Response guard

`hooks/reply-guard.mjs` is the `SubagentStop` hook for the four dispatchers. A delivered handback
needs no further request; if the dispatcher stopped without one, it asks once for a handback.
Stop observations still run after delivery. Its stop audit checks that every tool call in the
dispatcher transcript passed through the gate. A bypass raises
an alarm in the same turn (“do not trust this dispatcher answer”) and in the witness.

The witness separates the last observation from the last confirmed violation and match, per host
and cause. On 2026-09-27, three clean handbacks on a newer host still left `doctor` warning about an
old missing-type alarm. Keeping history must not keep that warning alive. Missing ids clear only
after a stop of the same dispatcher type on the same host supplies both ids. A tool-gate violation
clears only after a complete, readable audit accounts for every tool call and healthy gate state
confirms a delivered runner handback without a receipt conflict. A refused attempt, a synthetic gate
`FAIL`, an already-alarmed audit or an unreadable transcript cannot prove recovery. Intercepted
handback timestamps include refused attempts and never clear a cause.

A stop with `agent_id` but no `agent_type` alarms only with evidence tied to that stop: healthy gate
state stamped with a registered dispatcher type and actual gate activity, or an assistant Bash
tool call whose command is a standalone `llm-bridge run` for a registered role.
Prose, tool results and command substrings are not evidence; `--agent` does not supply the missing
host type. Without evidence the observation is undetermined and clears nothing. A later recognized
dispatcher stop with both ids on the same host clears the missing-type cause. The 13 older untyped
alarms across nine host versions had no dispatcher evidence; migration preserves them as
`legacy-untyped-unverified` history rather than claiming they were confirmed or repaired.

Before its handback exits, the hook also reads `message.model` from the assistant entries in the
dispatcher transcript and records the comparison in `state/dispatcher-model.json`. The 2026-09-25
TradeForge report was based on a hook's `(inherit)` label, and the VS Code panel also showed the
parent's model while dispatcher transcripts showed the pinned family. Only the transcript is
evidence of the model used. Families are parsed structurally across old, new and cloud-qualified
model ids, without an id table that goes stale with every release. Any parsed family differing from
the pin is a violation; at least one parsed family and all matching is a match. Unparseable records
are not evidence; no parsed family or an unknown pin makes the observation undetermined.

The pin is the installed package contract, not a guess at which definition the host chose. The
home's `.installed.json` must be format 2 with a complete inventory, no legacy partition and at
least one owner. Every recorded user or project root must have an agent definition with the right
frontmatter `name` and the same parseable model family. A missing, unreadable, unparseable or
disagreeing owner makes the pin undetermined, with reasons naming the problem. A mismatch raises
a same-turn warning alongside any tool-audit alarm, even if writing the model record fails; it
does not block the stop. Both observation records use the locked, atomic ledger described in
[Artifact formats](artifact-formats.md#observation-ledger).

An old record migrated to format 2 without a terminal keeps an incomplete inventory; updates do
not ask again, so since 0.6.11 every model observation remains undetermined. Only the operator can
account for hosts not in the record. After enrolling any missing host, run
`llm-bridge inventory confirm` in a terminal to declare the recorded hosts complete. It sets
`inventory: complete` and removes `legacy`, preserving owners, fingerprints and all other fields.
The pin reason and `doctor` owner rows name this repair; confirmation itself records no model
match and clears no violation — the next dispatcher stop supplies that evidence.

The run is identified by its **receipt**: the dispatcher gate records the run folder from the first
`RUN=` or `ATTACH=` line of the runner's own stdout, once, under the host's session and agent ids; a second,
different folder is kept as a contradiction and the handback becomes a `FAIL`. Neither the order id
nor a search of recent runs on disk identifies the run, and the task file is never re-read. It also
checks that the response:

- contains `RUN=` with an existing directory;
- is not issued over a live or abandoned run without a verdict;
- **names every live `codex-build` run for this project, not only the one being quoted**;
- **names the run its receipt names** — a reply without a receipt, with another folder or over a
  contradictory receipt is blocked;
- is confirmed by `meta.json`;
- does not declare a status that contradicts `meta.json.status`.

The third check was added after 2026-08-05: the dispatcher returned the verdict of the first run
while leaving the second running in the background, and the orchestrator edited files in a tree
that another run was snapshotting before and after itself. The guard reads the project's entire
run directory, so omission no longer works: the fact comes from disk, not response text. Only
`codex-build` runs count—reconnaissance, review, and advice live in the `read-only` sandbox and do
not touch the tree. They can safely run alongside other work; blocking a response because one is a
reading run would spend the attempt budget and then the turn on a run that interferes with nothing.

The guard can stop a turn because the promise “the run is still active” is not a result, while the
worktree is occupied by worker. Form errors are blocked a limited number of times; for external
state, once attempts are exhausted, the guard ends the turn through `continue: false` so an
unconfirmed response cannot pass silently.

## Order gate

`hooks/order-gate.mjs` is the `PreToolUse` hook on the tool that launches a dispatcher. The `prompt`
of an Agent call to `codex-scout`, `codex-build`, `codex-review`, or `codex-advisor` is exactly one
line, `task file: <absolute path>`; the whole order (order id, scope, phase, grants and the rest) lives
in the header at the top of that file. The hook refuses prose, every former order label in the call in
any spelling (`order id:`, `order-id:`, `continue: none` — "moved to the task-file header"), a
misspelled, duplicated, empty, placeholder, relative or shell-unsafe task file, and names the agent's
header template in the refusal. It then reads the file: the header's own problems and the order
schema's problems (missing required label, a label of another agent, a placeholder) are refused before
any grant is considered. Only a valid `continue:` or `retry:` header grant hands the order to the
runner's grant rules; otherwise an order id already owned by a run with a different task-body hash is
refused before Codex is invoked. The canonical command is `llm-bridge run --agent <type> --task-file "<path>"`,
built by `lib/dispatcher-command.mjs` from the call alone.

Before prompt validation or any continuation/retry exit, the gate refuses an explicit `model`
field, even a matching family or `inherit`: the installed definition is the one place that owns
the pin. Otherwise a later package pin change would leave orchestrator prompts silently on their
old setting. Migration cost: drop `model` from dispatcher calls in orchestrator prompts.
It also refuses a foreign-family `CLAUDE_CODE_SUBAGENT_MODEL` when the session transcript's host
version proves that the environment overrides frontmatter: before 2.1.251, or with
`CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` from 2.1.257. A matching family passes; unknown host versions,
unparseable environment families or an undetermined installed pin do not justify refusal and are
left to the stop observation. A known refusal happens before the dispatcher spends Claude quota.
The refusal cannot tell where the value came from: a running Claude Code session can keep a key
removed from `settings.json` env until it is restarted, while an added key reaches open sessions
(observed on host 2.1.304).
The remedy is to remove the key wherever it is still set and fully exit and restart each affected
Claude Code session.

Another hook can rewrite the call after this gate has seen it, and the host can choose a model
the gate did not request. After an observed leak, the gate warns on every later call of that
dispatcher type, rather than refusing work whose cause is outside the call. A later confirmed
match of that type on any host clears this warning; an undetermined observation does not. The
projection uses ledger sequence numbers across hosts and leaves each host's incident history intact.

The gate and the runner share one definition of which task owns an order id
(`lib/runner/order-owner.mjs`); a second copy would drift, and drift between two such lists is what
this package keeps paying for. Uncertain disk state — an unreadable task file, no runs directory
yet, a run folder written a moment before its `status.json` — passes silently, per folder rather
than per directory, so one stray folder cannot disarm the check for every other order.

A dispatcher call carrying `name` or `team_name` is refused before launch: it would start a
teammate, whose `agent_type` is its name and whose handback goes through `SendMessage`, outside the
dispatcher gate.

## Worktree lock

`hooks/worktree-lock.mjs` is a `PreToolUse` hook on file-writing tools (`Write`, `Edit`,
`MultiEdit`, `NotebookEdit`) and on the shell tools beside them. It rejects an edit if the file is
inside a repository held by a live `codex-build` run and names the run directory, agent, slug, and
repository.

The guard reports; the lock prevents: learning about another run and being unable to corrupt its
snapshot are different things, and the 2026-08-05 incident caused false test failures precisely on
the second point. Paths are compared as everywhere in the package—forward slashes, no trailing
slash, case-insensitive, and without `realpath`.

Known limitation: parsing a shell command line is unreliable, and blocking all of `Bash` is
impossible—the run needs builds and tests. `shell-write-intent.mjs` refuses the obvious writing
forms before they run, and `worktree-witness.mjs` compares the tree afterwards against the run's
snapshot; between them a write that slips through is named rather than silently accepted. The witness
judges with the verdict's own instrument — `state-before.txt`, `worktreeSnapshot()`, the environment
split and `outOfScope()` — so the live warning and the final verdict cannot disagree: until Plan_58 it
read `git status --porcelain` on its own and accused a run of editing its own artifacts, the
orchestrator's tooling files and gitignored notes.

## Whether the host still applies a refusal

Every guard above refuses work with `permissionDecision: "deny"`, and the sibling key of that same
object stopped being honoured between hosts 2.1.119 and 2.1.231 without printing anything. The
suite proves a hook returned a refusal; it cannot prove the host applied it.

`llm-bridge doctor` therefore carries a `hostContract` line reporting what is known for the host
that actually ran the session, and a `sessionHost` line identifying that host. Both `doctor` and
`install` judge the newest host version observed in a session transcript. The 2026-09-25 incident
showed why: sessions ran in VS Code extension 2.1.282 while `claude` on `PATH` was 2.1.281, so
judging every contract against `PATH` tested the wrong host. The extension sets
`CLAUDE_CODE_EXECPATH` and `CLAUDE_AGENT_SDK_VERSION`, and every descendant `claude` inherits them;
neither value identifies the session host. Its transcript entry's `version` is the host identity.
The dispatcher gate is registered on every shell call and records that version once per session in
`state/host-observations.json`; session observations are kept for 7 days and host versions for 30.
`doctor` prints one `otherHost:<version>` line for each other observed version (`ok`, `warn` with
the probe command, or `fail` with exit 1). With no observed session, `doctor` and `install` say so
instead of reading `PATH`. The `hostContract` line reports never probed, probed on another host
version, refusals ignored (which names the guards it makes inert and exits non-zero), verified, or
a host whose version cannot be read.

`.host-contract.json` and `state/dispatcher-contract.json` keep one verdict per host version. A
measurement of an executable reporting version V applies to every host of version V; older
single-version files are read as verdicts for their own versions only.

Doctor also reports `handbackWitness`, `dispatcherModel:<type>` rows and four dispatcher contract lines:
`dispatcherContract:agentIdentity`, `dispatcherContract:shellStdout`,
`dispatcherContract:shellFailure`, and `dispatcherContract:agentTranscript`. Verified contracts
are `ok`; never probed, another host version, and unknown host version are `warn`. A measured
change is `fail` and exits 1. An unreadable record produces one warning naming its file.

Witness and model checks judge every host whose dispatchers ran in the last 24 hours, using the
latest recorded session activity, intercepted handback or witness/model observation for each host
version. This is recorded activity, not a claim that a session is still alive. On 2026-10-07 two
VS Code windows ran 2.1.291 and 2.1.292; the newest-host selector hid the non-newest host's
observation in history, where a model violation would have printed `ok`. Plan_67 D12 makes both
active. Contracts, `otherHost:*` and install still use the newest observed host selector.

`handbackWitness` is `warn` for an unresolved cause on any active host and otherwise `ok`; it
never changes the exit code. Its violation details name each host with `host <version>:`.
With no active hosts it says “No dispatcher activity in the last 24 hours.” Intercepted attempts
are displayed separately from recovery evidence. Recovered causes, unresolved causes on hosts
outside the window and unverified legacy alarms remain a history sentence with counts, without
active warnings. `doctor` interprets an old witness in memory without writing it; the next witness
write migrates it under the lock. Older SDK-based sightings cannot identify a host.

Each active host's model entries get their own `dispatcherModel:<type>` rows prefixed
`host <version>:`. A latest violation is `fail`, and a model `fail` on any active host reaches
exit code 1; an undetermined observation is `warn` (including a still-undisproved earlier
violation), and a match is `ok`, with recovery named as history. With no model entries for active
hosts, `dispatcherModel` is `ok` and says “Not observed in the last 24 hours — recorded when a
dispatcher stops.” Hosts outside the window remain one history sentence with entry and unresolved
violation counts, not active warning rows. Their incidents are kept, not disproved by inactivity;
a recovered incident or a fresh installation must not recreate the witness's permanent warning.

`llm-bridge doctor --probe-contract` performs the measurement. By default it targets the newest
observed host version; `CLAUDE_CODE_EXECPATH` and `claude` on `PATH` are candidates only when their
own `--version` matches it. Use `--probe-executable <path>` to name an executable explicitly;
`--host` selects the Claude Code configuration, not the probe executable. The command prints
`probe: target <version> at <executable> (<source>)`. It builds a throwaway rig outside the
repository, registers one temporary hook there refusing one marker command, runs the target host
inside the rig with only the tool under test allowed and with settings read from the project alone,
and judges by whether the marker file appeared. The verdict is written next to the installation and
bound to the host version, because the host is what updates underneath an installation. A host that
completes the run but writes a different version into its transcript records nothing.

The probe takes up to two minutes and one host session with a short subagent, spent from the
operator's Claude quota, so it never runs on its own: not from
`doctor` without the flag, not from `install`, not from the suite. A run that could not measure —
no executable matching the target version, a crash, a timeout, a hook that never fired — records
nothing and exits `2`; an absent marker counts as a refusal only when the hook fired and the host
survived to the end. The same host run measures the four dispatcher contracts;
`state/dispatcher-contract.json` is written only when the host completed the run.

## Installation into another Claude Code configuration

The installer lays out the files—`llm-bridge install` (or `npm run dev:install` from a clone). There
is no longer anything to copy by hand. The repository's `src/home/` is copied one-to-one into
`~/.lyupro/.llm-bridge/`, so every path below `hooks/` and `lib/` is identical in source and on
the host. `package.json`, required by npm outside that image, is the one documented exception.

| Root | What lives there |
| --- | --- |
| `~/.lyupro/.llm-bridge/` | runner and its modules (`lib/`), guards (`hooks/`), detailed guidance (`guidance/`), `config.json`, `conventions.md`, installation record `.installed.json` |
| `~/.lyupro/.llm-bridge/state/` | Per-dispatcher state (pruned after 7 days), `host-observations.json` (sessions kept 7 days, hosts 30), `load-witness.json` (loads kept 30 days), `handback-witness.json`, `dispatcher-model.json`, `dispatcher-contract.json`, `reply-guard-tries.json`, and `diagnostics/*.last.json`; the witness and model ledgers are purge-only; `update` removes diagnostics formerly under `~/.claude/logs/` |
| `~/.claude/agents/llm-bridge/` | four agent definitions—Claude Code reads them only from here |
| `~/.claude/commands/llm-bridge/` | two command files: `/llm-bridge:env` and `/llm-bridge:usage` |
| `~/.claude/rules/llm-bridge/` | always-loaded delegation core (`core.md`), copied without placeholder processing |
| `~/.codex/rules/` | Codex CLI rules file; the directory is not ours |

Agent and command markdown is placeholder-processed on install, and the frontmatter is re-emitted as
valid YAML afterwards: any value a YAML reader would not take as a plain scalar is double-quoted.
This is not tidiness. On 2026-08-10 the stop-guidance sentence — `` before `TaskStop`: TaskStop
removes the wrapper … `` — entered `description:` unquoted, and a colon followed by a space starts a
nested mapping, so the frontmatter did not parse and Claude Code registered none of the four
agents for five days while `doctor` reported every file present. `doctor` now parses each installed
definition and checks its `name`, and the suite parses everything the installer would write. A definition whose content differs from the packaged one is reported as `fail` and exits 1 rather
than warning: the drift that matters is a call form no permission rule matches, and a host in that
state stops every delegation while looking healthy to a script. The remedy printed with it is
`llm-bridge update --force`.

Files on disk and what a session loaded are different questions. On 2026-10-21 (host 2.1.304)
and twice on 2026-10-26 (host 2.1.310, sessions starting at 12:15 and 14:50 UTC), the initial
agent listing lacked every `codex-*` dispatcher despite the installed files. The first
`codex-build` call failed with `Agent type 'codex-build' not found`, without an Action row,
and the order went to the fallback Claude on the operator's quota. The `agents` row now says
it checks only files on disk; `sessionAgents` replays the listing of every load-witness session
whose transcript changed within the last nine days, names each session whose listing proves
a dispatcher absent and advises restarting its window if still open. It reports verified,
not-verifiable and skipped counts rather than treating missing evidence as a healthy session.
The nine-day window was the operator's 2026-10-27 decision: `doctor` runs only by hand, and
replaying all 30 days (1.9 GB of transcripts) cost 13.6 seconds. The row never affects the exit
code, because a closed window must not fail `doctor`. Before a call can reach the host error,
the order gate refuses proven absence with `dispatcher-not-loaded` and `restart-window`:
restart the window and repeat the same order unchanged, never hand it to the next executor or
do it yourself. Unknown evidence leaves the call unchanged; on 2026-10-21 the dispatchers
appeared in a later listing delta about 30 minutes after start, so an initial snapshot alone
cannot establish the session's current listing.

The installation record's version and the home's actual files are different questions too.
On 2026-10-21 `npm run dev:install` copied a newer clone's home image, including a new guidance
topic using `{{agent-budgets}}`, into `~/.lyupro/.llm-bridge/` while `llm-bridge` on `PATH`
was the older global npm copy 0.6.19. `llm-bridge guidance budget` failed with "unknown
placeholder", yet the same command's `doctor` printed
`[ok] installation: @lyupro/llm-bridge@0.6.19 (matches package)`: that row compares only the
name and version in the installation record with the running package, never the home's files.
The `homeImage` row now compares every image file under the brand root in the install plan,
including the copied `package.json`, with the bytes the package of the running command would
install. Seeded files (`config.json` and conventions) and state are excluded, so operator edits
do not trip it. Matching files are `ok`, with their count; differences are grouped as missing,
changed, unreadable and extra (files in the record's image but not this package's plan), and
any difference is `fail`, counts in the exit code and names `llm-bridge update --force` run
with this same command as the repair. Without an installation record the row is `warn`.
Recording whether an install came from a clone or package would miss a clone of the same
version or later local edits; comparing the live image catches both. Normal package users
do not see this failure because `update` copies the home from the same package as the CLI;
the mismatch comes from installing out of a clone or another version beside a different
command on `PATH`.

`install` also places the rules core and `update` keeps it equal to the package. A foreign file
already at the planned rules path but absent from the installation record is `unowned`: update
stops rather than treating it as new and overwriting operator text (Plan_64 B2c). `--force`
explicitly permits that overwrite. The `doctor` row `claudeRules` checks the installed core
against the package: matching bytes are `ok`, missing or differing files are `fail` with
`llm-bridge update --force` as the remedy; before installation it is `warn`. Presence and
matching bytes do not by themselves prove that a host session loaded the file.

Exactly this minimum remains in external directories: an agent file elsewhere means the agent
does not exist. Symlinks from `~/.claude` to our directory were rejected—creating them on Windows
requires administrator rights, so installation would fail for an ordinary user.

Command files are shipped specifically as copies. Claude Code determines a command's namespace
from the file's physical location and does not understand symlinks or pointer files for this
purpose—therefore renaming the directory changes the command prefix.

Hooks are registered in `settings.json` **by invocation**, not by file path:

```json
{
  "hooks": {
    "SubagentStop": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "llm-bridge hook reply-guard",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

This keeps file moves and runtime version changes from becoming edits to someone else's
configuration. Guard names are `reply-guard`, `order-gate`, `worktree-lock`, `prune-guard`, and
`stop-guard`; each guard's matcher is defined by the package itself. The `SubagentStop` matcher may
cover all subagents: the guard itself passes types other than `codex-scout`, `codex-build`,
`codex-review`, and `codex-advisor`.

If the command is not visible through `PATH` (installation through `npx`, a clone without
`npm link`), the installer writes the full path to the guard copy in
`~/.lyupro/.llm-bridge/hooks/`. `doctor` prints which form was recorded and why, together with the
version that form will actually start: the command form executes code from the globally installed
package; the path form executes the copy placed by the latest installation.

If `settings.json` already has a `SubagentStop` group, the installer adds the command hook to the
existing structure without replacing unrelated hooks and backs up the file before writing.

What remains is to check `codex --version` and Codex CLI authorization—the package does not install
them.

For Codex rules, `doctor` reports file integrity separately from `rules owners` rows naming
installation records and their verified hosts. `rules ownership` warnings name every unknown
reference and its reason, or a detached record whose complete inventory has no owner of this
file. Unreadable, invalid, legacy or incomplete records and pending hosts cannot prove complete
ownership. Matching file bytes do not turn those warnings into a healthy owner count; see the
[Codex rules index](#environment-configuration).

Each `pending install` warning names an unfinished host, its command and start time, and prints
two recovery commands: `llm-bridge install --host "<root>"` (or `update`, matching the stored
command) to complete it, and `llm-bridge uninstall --host "<root>"` to remove it. Recovery uses the
stored root; uninstall also reaches a pending-only host or a vanished folder without recreating
it, and preserves the mark if the host's settings cannot be read.

Without an installation record, or when its host view has no rules metadata, `doctor` still
inspects the rules file and index. A leftover file is `warn` with `matches retained installation
fingerprint`, `modified after installation` or `integrity since installation cannot be proven`,
together with `llm-bridge uninstall --host "<root>"` in a terminal and the ownership rows.
If another live installation owns the file, it says `belongs to another installation` and shows
that owner, without a leftover integrity verdict or cleanup advice. An index without a file is
reported as `no rules file; the index still lists references`; with neither, the pre-installation
warning remains. An unreadable leftover file or invalid/unreadable index is `fail`. These
checks write nothing and create no directories.

`llm-bridge doctor` also probes the Codex sandbox before an order, sequentially for
`sandbox:read-only` and `sandbox:workspace-write`, and names the probed repository or current
folder. A live sandbox is `ok`, a dead one is `fail`, and an inconclusive or unsupported probe
is `warn`; an inconclusive read-only probe prevents the writing probe from racing a setup that
may still be running. On Windows it waits up to 55 seconds for a check that another window has in
progress. A probe that no longer fits into the 115-second limit of the diagnosis is a `warn` that asks to
rerun `doctor`. When Windows launch replies report a reused check, run `llm-bridge doctor` to check
the sandbox live.

The `sessionLog` row checks this host's newest Codex session log with the same reader used by
stall recovery. Plan_80 E11 requires this live format check because synthetic fixtures can stay
green after a Codex update changes the real log format. Recognized logs (including a last line
still being written) are `ok`; unavailable, empty or unrecognized logs are `warn`. A warning means
Plan_80 stall recovery will see this host's logs as unknown evidence. This row never fails doctor
or changes its exit code, and reports structural metadata without log content.

The doctor evidence lines read one shared 30-day walk of run records from the resolved runs root.
The `silenceCalibration` row reads run metadata from the resolved runs root for the last 30
days, grouping successful runs with recorded pauses by role and phase. Under Plan_80 E25
this row is diagnostic only: silence never stops a run in any role or phase. It reports
counts and the longest pause against each run's frozen `silence_policy.threshold_ms`;
threshold breaches (including healthy long thinking) and no eligible runs are `ok`.
Continuations share their parent's Codex thread, so their pause is read from
`pass_longest_quiet_gap_ms`, measured inside the continuation's own pass window rather
than across the thread; an older continuation record without that field is skipped and counted
in the row, and a fresh pass falls back to `longest_quiet_gap_ms`, which covers the same window.
Unreadable metadata records are counted as skipped; only scan
errors, including an unavailable runs root, produce `warn`. This check writes nothing,
never fails doctor, and does not change its exit code.

The `silenceWatchdogShadow` row counts shadow watchdog decisions on successful runs
(false stops), deadline outcomes (true stops), and other outcomes by role and phase,
alongside observations without decisions, unobserved runs, and faults. It also shows
off, armed, unrecorded, and unknown-version records outside the shadow cohort.
Under Plan_80 E25 this row is diagnostic only: false stops are `ok`; only scan errors,
faults, unknown versions, or armed records produce `warn`. Silence-based stopping is
permanently retired; the watchdog only records (`shadow`) or is `off`, and the runtime
refuses `armed`. This row never fails doctor or changes its exit code.

The `recoveryBudgetDrift` row groups automatic continuation children by role, phase,
recorded budget, and calibration. Deadline outcomes warn that the budget needs upward
review; at least 20 complete successful children without deadlines or incomplete records
can support a lower budget, subject to the current package calibration. Not-started and
unknown-version children are counted separately; unknown versions warn, and no children
means automatic recovery was not exercised. Change a budget and its evidence together in
`recovery-policy.mjs`, then release. This row never fails doctor or changes its exit code.

The `recoveryEnablingGates` row reports manual continuations of stalled advise runs
under Plan_80 E15 (1) and E19, counting distinct parents toward the three-trial gate.
It records OK and other outcomes and compares elapsed time with each recovery budget;
unknown parents or timing warn rather than count as clean evidence. Reaching the gate
is informational: review every outcome, then decide automatic recovery separately.
Doctor never enables recovery, fails this row, or changes its exit code.

The `adviseDeadline` row counts failed `codex-advisor` advise passes stopped by the deadline
in the last 30 days, grouped by their recorded `worker.json#budget_minutes` allocation;
missing or unreadable budgets are counted as unknown. It warns from three `recent-activity`
passes on the current effective advise budget and suggests raising the advise budget in
`src/home/lib/agents.mjs`, then a release (Plan_80 E32, E35). `silent-stall-candidate`
passes and earlier budgets never warn: stalled passes are continued with `resume:`.
This row never fails doctor or changes its exit code.

A dead-sandbox row prints the diagnosis from `$CODEX_HOME/.sandbox/` logs and
`setup_error.json`; an order refused for the same dead sandbox prints the same diagnosis.
The 2026-10-10 TradeForge incident exposed only “setup refresh had errors” until the log named
the locked runtime file. The diagnosis distinguishes lines appended during the probe from
unattributed recent lines and offers a repair only for a verified incident signature. Otherwise
it asks the operator to inspect the log; it does not guess or repair the host. For the separate
PATH-miss readiness verdict and its recovery contract, see [verdict.md](verdict.md#statuses-and-process-codes).

## Uninstall and purge

`llm-bridge uninstall` removes one host: its permission rules, its hooks, the agent and command
files and rules core the package placed there, and its line in the home's installation record.
The shared home (`~/.lyupro/.llm-bridge/`) is several hosts' at once, so the image in it goes only when the
leaving host was the last one recorded and its hooks are really gone; a host whose hooks could not
be removed keeps everything it shares, so a repeat run after the fix finds it whole. A file is
removed only when its content proves it is ours — the fingerprint recorded for this host, or an
exact match with what the current package would write; anything edited stays and is named.
`config.json`, `conventions.md` and `state/` are operator data and stay.

The shared Codex rules file has its own decision, using the
[index and installation evidence](#environment-configuration): it is removed only when no other
owner remains, no unknown reference blocks removal, and its bytes match a recorded or retained
installation fingerprint. Unknown references keep an existing file when no live owner remains;
with another live owner, they are reported without changing the rest of uninstall's result.
A missing index warns that other installations may use the file, but a recorded fingerprint can
still permit removal.

In a terminal, uninstall may ask to retire only unverified version-1 strings and references to
records that no longer exist (`ENOENT`). It names each reference and whether its folder exists
(or folder existence could not be checked). Consent is all or nothing, offered only when these
are the sole blockers and the file's fingerprint is unchanged; ownership and contents are
rechecked under the rules lock. Yes retires the named references and removes the file. No,
Enter, EOF or no terminal keeps those references and the file. Existing unreadable or invalid
records, another home's incomplete/legacy inventory and foreign pending marks cannot be
confirmed this way: their diagnostics direct repair from the owning host or home instead,
using `llm-bridge update`, `llm-bridge inventory confirm` or the
[pending recovery commands](#installation-into-another-claude-code-configuration) as appropriate.
Unreadable records require repairing access or removing the record if that home is abandoned.
A mixed set offers no question and retires none of those foreign references.

The home-removal question comes first when needed. Its yes also resolves this home's inventory
doubt for the rules decision; it cannot resolve another home's evidence. A repeat
`llm-bridge uninstall --host "<root>"` reaches the same rules decision with no owner row or even
no installation record, using the retained fingerprint. With no live owner, an existing file
stays unresolved if evidence is missing or contents changed; today's package is no substitute.

Uninstall exits 0 when removal completes or a live owner legitimately keeps the file, subject to
the other removal checks; unresolved last-owner rules cleanup exits 1 (older releases returned 0
in these cases). A manually edited rules file with a recorded owner fingerprint is preserved
without itself making uninstall fail. Ctrl+C at a confirmation exits 130 before host changes.
`--dry-run` never asks or writes: it prints the decision and any proposed question, and exits 1
when cleanup cannot be established without confirmation or repair.

A new home starts with a complete inventory, but an old record cannot prove it named every host.
Migration to format 2 without a terminal leaves `inventory: incomplete`; later updates do not
repeat the question. Ordinary uninstall keeps the shared image when the last recorded owner of
an incomplete inventory leaves, unless the operator confirms that no other host uses it.

To complete the inventory before uninstall, run
`llm-bridge inventory confirm [--scope user|project] [--host <path>] [--dry-run]`. It requires a
valid format-2 record with at least one owner and shows the home, every recorded host and Codex
rules registry hints, marking roots whose folders no longer exist. Hints may be stale or belong
to another home; they are not proof of ownership. Enroll an unlisted host first with
`llm-bridge install --host "<path>"`, then answer yes in a terminal only if the listed hosts are
all of them. Confirmation holds the home's lifecycle lock and changes only `inventory` to
`complete` and removes `legacy`; it leaves owners, fingerprints and all other fields as read.
This allows ordinary shared-image cleanup after the last owner leaves, without consenting to
purge of operator data. No, EOF or a non-TTY leaves the record unchanged and exits 1; Ctrl+C exits
130. A valid `--dry-run` prints without asking or writing and exits 0; yes and an already-complete
record without `legacy` also exit 0.

`llm-bridge uninstall --purge` additionally deletes that operator data and idle shared sandbox
setup records listed at consent when the account's setup folder is inside the home being purged.
It preserves run records and their containing home. It runs one preflight before it touches anything,
in this order:

1. no recorded Codex run may still be executing — a live run is named with its `stop` command, and
   a run folder that cannot be read refuses as well, because it cannot be proven idle;
2. the installation record must be readable, and no other host may be recorded in it — no answer
   overrides another recorded host; uninstall it first;
3. you confirm that no other host uses the home (the record cannot prove its own completeness);
4. you separately consent to deleting your data, shown file by file.

Without a terminal both answers count as "no" and purge refuses: there is nobody to give consent.
A refusal or a cancel changes nothing. When the host's hooks cannot be removed, purge stops before
the home and exits 1. Run records in `~/.lyupro/.llm-bridge/runs/` and the old `~/.claude/codex-runs/` are user data; uninstall and `--purge` preserve both folders, keeping the home when it contains `runs/`.

`--purge --dry-run` takes no lock and asks nothing. It prints every refusal the real run would
meet — all at once, not only the first — and the removals under `If you confirm both questions:`,
so no line reads as permission already given. It exits 1 on a refusal or an unsafe entry, not for
the two questions every purge asks.

What purge cannot guarantee:

- **A run started during purge.** Starting a run does not take the home's lifecycle lock, so a run
  launched in the seconds a purge (or an update, or an uninstall) is changing the home may fail
  while loading. A file such a run recreates after purge is named by the final re-check, which then
  exits 1. Plan_74 closes this with an admission gate shared by runs and every lifecycle command.
- **A folder swapped mid-removal.** Links and junctions below the home root are never followed or
  deleted, and every ancestor is checked before its children. Node has no `openat`/`unlinkat`, so
  each removal resolves its path again; a deliberate replacement of an ancestor between the check
  and the removal is not caught. Only a process of the same user can do that, and purge gives it
  nothing it did not already have; the final re-check is not presented as protection against it.

## Documentation for maintainers

- [Run lifecycle](run-lifecycle.md)
- [`worker.json` contract](worker-contract.md)
- [`status.json` and `meta.json` formats](artifact-formats.md)
- [Verdict computation order](verdict.md)

Before a release, maintainers can measure rules-core loading on both host roles from a clone:

```bash
npm run release-check:rules-load-claude -- --model <model>
```

This check lives in `scripts/release-check/` and is not shipped in the npm package. The CLI
target is `claude` on `PATH`; the VS Code target is the extension's binary, supplied with
`--vscode-executable <path>` or taken from `CLAUDE_CODE_EXECPATH` only when it points under
`extensions/anthropic.claude-code-*`, or discovered from `extensions.json` registrations when
neither supplies a target. Discovery requires exactly one registered, platform-matching
candidate and no uncertain roots; otherwise the cell is `inconclusive` with candidates listed.
It does not rank versions or run binaries to break a tie. An invalid explicit executable path
is never rescued by discovery. Each target's version and required isolation flags are
preflighted before a session starts; a missing target or unsupported flag is inconclusive.

Default extension roots are `~/.vscode/extensions`, `~/.vscode-insiders/extensions`,
`~/.vscode-server/extensions` and `~/.vscode-server-insiders/extensions`. On macOS and Linux,
discovery also checks `$XDG_DATA_HOME/code-server/extensions` (defaulting to
`~/.local/share/code-server/extensions`). `--extensions-dir <path>` overrides `VSCODE_EXTENSIONS`;
either restricts discovery to that one root instead of the defaults. Relative paths are resolved
from the working directory. Missing default roots are skipped; unreadable or invalid registries
and unavailable override roots leave discovery inconclusive.

For each target the check creates a throwaway project with its own `.git` and runs the real
`install --scope project` with temporary `LLM_BRIDGE_HOME`, `CODEX_HOME` and `LLM_BRIDGE_RUNS_ROOT`.
It freezes the installed core's hash against the candidate bytes and the installation snapshot,
then makes one `claude -p` call with `--setting-sources project --strict-mcp-config --tools ''`
and the supplied model. The exact project-core `session_start` witness must match the frozen
hash and its session transcript version must match preflight; inherited user rules are not
release proof. Afterward it rechecks the frozen files, guards the operator's real installation
record and Codex rules against changes, checks for escaped witness sessions, and removes the
temporary tree. The 2026-10-10 manual run raised a UAC prompt; this check does not start Codex
or write the operator's homes to measure Claude's rules loading.

Each `cli` and `vscode` cell is `verified`, `failed` or `inconclusive`. Missing load evidence or
a missing/different transcript version is inconclusive, not proof of failure; a hash mismatch,
oversized core, changed installation, isolation escape or failed session/cleanup is failed.
Exit 0 means both cells verified, 1 means a failure, and 2 means inconclusive without a failure.
The attempt verdict is written to `docs/audits/release-checks/rules-load-claude.json` by default
(`--attempt-file <path>` overrides it), recording candidate revision/version, timestamps and
per-cell evidence and reasons. Cells preserve the target's `source` (`path` for the CLI) and,
when present, `selection`: why the VS Code binary was chosen, consulted roots, candidates,
rejections and uncertain roots, plus the chosen root, folder and extension version for discovery.
The cell's `version` remains the executable's observed version; selection evidence never changes
the verdict. The console appends selection source and reason, with root and extension version
when available, after the two role summaries. A release needs fresh verified evidence, not just
a successful install or an older attempt file.

Operator checklists (`docs/checklists/`), plans (`docs/plans/`), and one-off audits (`docs/audits/`)
are not part of the repository: they are detailed working notes for the maintainer and live only
on their machine. They are absent from a fresh clone.
