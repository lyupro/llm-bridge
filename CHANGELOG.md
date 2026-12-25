# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.10.4] - 2026-12-25

### Fixed

- A finished run whose process ID now belongs to another program no longer refuses `continue:`, `retry:` or
  `resume:` while its last heartbeat is still fresh (OW-149).
- Launches started together no longer refuse each other after five seconds. Each waits up to 90 seconds for the
  shared sandbox check, within one 115-second deadline for the whole launch, and reports the wait on stderr (OW-150).
- `llm-bridge doctor` waits up to 55 seconds for a sandbox check in another window instead of five, and a sandbox check
  starts no process that would not fit into the time left (OW-150).
- Waiting for a run that is already in progress no longer lasts for ever when its worker died and another program took the process ID. The
  wait ends after five minutes without a sign of life, writes nothing and says that a repeat is safe (OW-149).
- While `llm-bridge stop` waits for the worker, it starts no process. Before, it could start Git about once a second. A run closed during
  that wait says that its list of changed files is unavailable (OW-149).

### Added

- `status.json` records in `startup` how long a launch waited for the order claim, the sandbox check of another window and its own
  check (OW-150).

### Changed

- The rules core tells the orchestrator to send the first useful bridge order before its own work.
  `llm-bridge guidance workflow` gives the limits (OW-150).
- One command, `prune` included, reads process start times at most once for its own checks instead of starting PowerShell or `ps` for every
  recorded process ID (OW-149).
- When Windows refuses the CIM process query, as inside the Codex sandbox, the same PowerShell reads start times through
  `Get-Process` instead of leaving every process unverified (OW-149).
- `llm-bridge --version` loads 48 files instead of 181 (OW-149).

## [0.10.3] - 2026-12-21

### Fixed

- `projects` listings skip closing-worker process probes, and project summaries measure each run's files once (OW-147).
- Prune shares one worker start-time snapshot across planning and confirmed cleanup and rechecks only the affected runs (OW-147).
- Confirmed `prune` reconciles the active live catalog before deletion, preserves runs that remain
  listed, and refuses deletion when reconciliation or catalog coverage fails (OW-116 D4).

## [0.10.2] - 2026-12-20

### Fixed

- Never wait on stdin for a task. The runner read stdin to its end before it looked at `--task-file`, so an
  inherited pipe that nobody closed hung the call before a run folder existed. The task now comes only from
  `--task-file`; a call without it is refused at once and told to save the task to a file (OW-146 D1).

## [0.10.1] - 2026-12-20

### Changed

- Refuse retries with unrecognized verdicts, same-order continuations with live workers, invalid
  review changesets and task bodies without a blank line after the header. Name resume alongside
  continue and retry in the shared grant rules (OW-145).

- Admit a retry after capacity-then-silence only when the frozen launch profile orders a different
  known model. Refuse a second consecutive overload in the same order across CAPACITY and
  capacity-then-silence FAIL, and refuse unreadable retry predecessor evidence (OW-074 D3).

- Capture a recovery worktree snapshot only when launch closes an abandoned run with a baseline in the same worktree (OW-144 D1).

## [0.10.0] - 2026-12-19

### Added

- OK arbiter runs with probes attest a separate `probes.md` and summarize the probes in `report.md`.
  Export verifies and copies both files, and transport cleanup retains them. If companion publication
  fails, the report keeps the full probe blocks inline and the verdict stands (OW-143 D2).

- Use `llm-bridge report essence <absolute run folder>` to read a finished run's recorded verdict and key answer fields in at most 8 KB. The command verifies the answer digest when recorded and points to the detailed report. New replies with a readable recorded answer put the `Essence:` command before their report and log links.

- Read `llm-bridge guidance order-start` for a first order in any role and `llm-bridge guidance order-next` before
  repeating an order. The first topic also covers both advisor phases. The full `order` reference is still available.
  The `Action:` row points to `order-next` when you may need to write a grant or a replacement order.

### Changed

- Builds turn off personal MCP servers by default to save memory. Use the build order's `mcp:` label to keep the servers you need, such as a browser server. When the personal server list is unavailable, the build starts with the existing settings and reports it in the reply (OW-140 D1).

- Each `llm-bridge` command loads only its own code. A Claude Code hook call loads 16 package files instead of 330,
  which cut a small guard from about 300 ms to under 110 ms on Windows. Help, output and exit codes are unchanged. If the
  hook launcher itself cannot load, for example while npm replaces the package, the hook exits 1 and the host command
  proceeds (OW-139 D1).

- The two worktree hooks load heavy code only when they need it. `worktree-lock` skips the run lookup for a command that
  writes nothing, which cut its script from about 160 ms to about 50 ms on Windows; `worktree-witness` loads the
  comparison code only while a build is live. Their refusals and messages are unchanged (OW-139 D1).

## [0.9.0] - 2026-12-18

### Added

- OK scout, advisor `advise` and review verdicts record `answer_sha256`. Use `llm-bridge report reconstruct <absolute run folder> <path>` to render an unattested report from an eligible answer without an attested report, checking the answer digest when recorded (OW-142c).

- Successful scout, advisor `advise` and review runs publish `report.md` with a verified SHA-256 in
  their verdict record. If publication fails, the verdict and structured answer stand and the reply
  explains why the report cannot be exported (OW-142a).

- `llm-bridge runs show <project> <runId> --json` prints one attempt's stored `settlement.json`
  byte for byte (OW-098 D34).

- Delivery evidence records the completed Codex stdin write and, for continuations, the proven
  task-body origin. With `settlementMarking` enabled, newly marked attempts get a v2 receipt at
  first seal with the witnessed digests, original attempt ID, or explicit gaps for each witness.
  Existing seals retain their bytes and version (OW-098 D29, D31–D33).

- The home `config.json` setting `settlementMarking` defaults to `false`. After the live checklist,
  set it to `true` to register new launches and automatic recovery children as marked attempts
  on supported hosts and volumes. To roll back, set it to `false` in every home where it was
  enabled, wait for registrations that already read `true` to finish, and confirm that a new
  registration is unmarked. Existing marked attempts stay readable and retain cleanup protection
  (OW-098 D25).
- macOS gets an attempt-gate backend that is not used yet: until it passes a check on a real Mac,
  macOS registers new attempts unmarked and refuses the attempt gate for marked attempts created
  elsewhere (OW-098 D28).

- The package ships an empty list of accepted host versions for the future host-tool channel, generated from probe records and not yet read at runtime (Plan_84 S2, OW-103 D4).

- The runner can tell, by directory identity, whether a repository root is the child's Codex home, answering
  `unknown` on any doubt; nothing calls it yet (Plan_86 S1, OW-106 D1).

- The package ships an empty list of Codex CLI releases on which the home-root write refusal was checked, with a
  strict reader and a generator that stops on any check record until record decoding exists; nothing reads the
  list at runtime yet (Plan_86 S2, D2).

- The release-list generator now decodes check records offline. A Codex release is admitted only when one record
  proves both outcomes: an ordinary repository was written, and the repository that is the Codex home got an OS
  "access denied" with its bytes untouched. The record must also carry policy evidence for that exact release.
  Malformed, duplicate or conflicting records stop generation, and the list stays empty until the first live check
  (Plan_86 D4, slice S4a).

- `codex-arbiter` accepts a third trigger, `operator-request`. Use it when the operator doubts a reversible decision
  on which the advisor and the orchestrator agree. It needs at least one completed OK advise run, which may agree
  with Position, and a non-empty `## Operator doubt` section naming what to examine. The arbiter tests the weakest
  shared premise and returns a better option or a concrete strengthening. All trigger rules (parser, evidence check,
  prompt stance, refusal texts) now come from one table (OW-114 D1, slice S1).

- A new `codex-arbiter` order is no longer treated as a repeat of an advisor run that shares its slug or task text.
  Each agent in the order registry now declares how its earlier passes are found: the arbiter only by the same
  agent and the exact, case-sensitive order id, and arbiter runs never join another agent's task chain
  (OW-114 D1, slice S2a).

- Repeating a `codex-arbiter` order id no longer advises `continue:`, which the arbiter refuses. The refusal says a
  new arbitration needs a new order id and names `retry:` or `resume:` only when the runner would admit it. The same
  order id with a changed brief is refused as an owner conflict before attaching; a `resume:` note is exempt
  (OW-114 D1, slice S2b1).

- Ready grant lines name only labels the order's agent accepts, both in runner hints and in failure replies: the
  arbiter is never offered `continue:`, the builder never `resume:`. When no line fits, the runner says the agent
  does not accept that grant and a new order id starts a new pass (OW-114 D1, slice S2b2).

- `llm-bridge guidance arbiter`, the `codex-arbiter` agent file and the core rules describe all three triggers and
  how a repeated arbiter order id is handled. A test keeps both trigger lists equal to the policy table (OW-114 D1,
  slice S3).

- `npm run release-check:codex-home-root-refusal` checks one Codex release on Windows: in a fresh fixture outside
  TEMP and git it runs `codex sandbox` twice with a small witness, proves that a plain folder is writable and the
  Codex home is refused with access denied and unchanged bytes, and writes a create-once evidence record that the
  release-list generator decodes (Plan_86 D4, slice S4b).

- A per-root live-run catalog format and its reader: a checksummed snapshot plus a separate activation record, read
  with at most two file reads however many closed runs the root holds. `doctor` reports its coverage as
  `liveCatalog` (legacy, idle, candidates or unknown). Nothing writes the catalog yet; hooks still scan every run
  (OW-116 D1, slice S2).

- A pass stopped on its deadline whose complete stream ends with Codex reconnecting because the model is at
  capacity now says so: the FAIL reason ends with "Last transport report: model at capacity, then silence." and
  `meta.json` records `stop_fact`. The verdict and exit code stay FAIL and 1; a pass that recovers is unaffected
  (OW-074 D2, slice C1).

- Such a capacity-then-silence FAIL now answers accordingly on every delivery path (first reply, cached and waiting
  attach, metadata-only attach, appended grant hints): the situation is named, automatic continuation and the grant
  are blocked, the reply ends with one `Action:` row (another model and one retry on a fresh thread, or wait and
  send a new order), and no ready `resume:` or `retry:` line is printed. Older FAIL runs without `stop_fact` are
  recognised in memory from their frozen artifacts and re-rendered without touching the run folder
  (OW-074 D2, slice C2b).

- A `resume:` or `retry:` grant naming such a capacity-then-silence run is now refused before start, also for grants
  written earlier or by hand; no run folder is created and the refusal points to a new order after changing the
  role's model or waiting. Retry stays refused until the bridge can prove the next pass runs on a different model
  (OW-074 D2, slice C3a).

- A free pre-start refusal for a Windows `codex-build` whose repository is the child's Codex home, when the
  `codex` the worker would launch reports a release on the shipped checked list; the list is still empty, so no
  build is refused yet. Troubleshooting case T07 explains the refusal (Plan_86 S3, D3). Codex CLI 0.172.0, and the
  same sandbox code through 0.176.0-alpha.21, was reviewed and not admitted: a configured writable folder above the
  Codex home passes write access down to it, so a refusal could stop a build that would succeed (Plan_86 D5). Keep
  writing builds in a working copy outside the Codex home.

- Troubleshooting cases T05 for Git dubious ownership and T06 for host refusals before the runner starts.
  Order guidance points to T06 when the host refuses a launch without an `Action:` row (OW-109, Plan_85 S1a).
- `llm-bridge projects <project> --json --order <id>` returns exact, case-sensitive matches after trimming
  whitespace from the supplied ID, plus every row with a null `order_id`, in folder-name order without
  selecting a latest run. A null `order_id` means the folder's order could not be read, so stop and inspect
  that folder before acting on the order. `[]` means every run folder was listed and had a readable
  `order_id` different from `<id>`. Exit 1 prints no rows if the project is unknown, its folder cannot be
  listed, or the installed home lacks the filter. Exit 2 reports invalid usage, including a missing, blank,
  or option-like ID, a repeated `--order`, or use of the filter without a project or `--json`.
  (run contract 512354a87f42; OW-098)

### Changed

- `llm-bridge report export` accepts attested reports from OK `codex-arbiter`, `codex-scout`,
  `codex-advisor` (`advise`) and `codex-review` runs. It publishes the verified bytes with a
  non-replacing hard link and removes the two-second wait for partial destination files (OW-142b).

- Windows launches reuse a matching healthy Codex sandbox check, so they skip both sandbox startup
  processes while still checking for a busy worktree and registering the run. The reply names the
  original check and points to `llm-bridge doctor` for a fresh one (OW-134b3c2).

- Windows launchers that share a Codex home now wait up to five seconds for the sandbox setup lock.
  An unfinished check pauses fresh checks for two minutes. Deferred launches and setup record
  failures refuse before retention or run registration, with no quota spent (OW-134).

- Run retention has one owner: the home's `retention.days`. New installs seed 90 days, and the fallback for a
  missing config matches the seed. Broad gentle `prune` without `--older-than` now uses the same value instead of
  its own 30 days, and refuses before walking any folder when retention is disabled or the value is unusable;
  existing hosts keep their seeded `config.json` (Plan_88 S1, D1). Run-folder dates and `--older-than` dates are
  read as host-local time.

- Permission rules now grant only the installed `llm-bridge` command. The relative `node bin/llm-bridge.mjs` rules
  let any repository's `bin/llm-bridge.mjs` run without a prompt; they are kept as a literal catalog of retired
  pairs, and `uninstall` removes each one only from its own permission list, so an operator's stricter copy in
  another list stays (OW-117 S1). `install` and `update` now retire those pairs too, and an otherwise current
  installation is no longer reported as having nothing to do while one of them is still in the settings (OW-117 S2a).
  `doctor` now fails and exits 1 while a retired pair is back in its original list, naming the settings file, list
  and rule, and `settings export` lists the retired pairs under `retired.entries` (OW-117 S2b).

- Hooks that look for live runs now rule out closed and malformed run records before they touch the heartbeat file,
  so every hook call skips one file-system probe per closed run. Which runs count as live is unchanged (OW-116 S1).

- Order guidance now says who chooses a build's file boundary: for assigned work the orchestrator picks `scope`
  and `scope new` itself, also after continuing a conversation, and asks the operator only about a real product
  decision; explicit path prohibitions, data-transfer consents and sandbox decisions still bind. The example
  header shows an implementation file in `scope` and a new test in `scope new`, and the Claude rules core points
  to that section (OW-111 D1).

- `RUN=` and `ATTACH=` lines end with ` run-id=<id>` when the attempt has a recorded ID. Earlier
  fields and the folder path are unchanged. Clients that compare the whole line or read everything
  after `started=` as the time must split off the ` run-id=` field (OW-098 D36).
  (run contract 1cfbfd3db7ba; OW-098)

- Run rows from `llm-bridge projects --json` now include `schema`, `runId`, `orderId`,
  `lifecycle`, `outcome`, `outcomeReason`, `endCause`, and `repositoryIdentity`. Sealed rows
  take `order_id` and order-filter membership from the stored record that `runs show` prints.
  The row protocol is now 2, so a mismatched package and home print `Run llm-bridge update`.
  (run contract 487979815df8; OW-098)

- Fresh task-file runs send the task body to Codex as raw file bytes. The runner's scout
  sub-question instructions and Verify guidance sit outside the verbatim block (OW-098 D30).

- `llm-bridge prune <project> --purge` is refused until prune and registration share a project
  lock. Named-run purge and gentle project cleanup remain available (OW-098 D26).

- Prune and retention leave an unmarked run folder alone if its `status.json` is unreadable or
  damaged, or if its registration entry dangles. `prune --purge` refuses if it cannot inspect the
  whole deletion footprint. Prune lists the protected runs it skips and includes `protected`
  in JSON only when there are protected runs to list (OW-098).

- Git dubious-ownership refusals show the checkout, owner and Git user when available and direct the operator
  to troubleshooting case T05 (OW-109, Plan_85 S1b).

- After `LIMIT` or `UNAVAILABLE`, the saved reply and every refusal hint show one handoff
  line in place of `continue:` or `retry:` lines. A `continue:`, `retry:` or `resume:` under
  the handed-off order id is refused before start with that status's `Action:` row and
  creates no run folder. Once quota or access returns, return the work to Codex by
  commissioning a new order id with one `continue:` naming the last run and the identical
  task. An advisor restarts at `scope`. A cross-order `continue:` is refused if the named
  run has no verdict, its worker may still be writing, its verdict is unrecognized, or
  the task text differs after a handoff (run contract 92bb0a3a8c47; OW-098).

- `llm-bridge run --help` now describes the contract for callers: exit 0 on the first call
  confirms launch only, and an identical repeat attaches and returns the recorded outcome. It
  lists the `RUN`, `STARTED` and `ATTACH` receipt forms and the recorded statuses (`OK`, `FAIL`,
  `LIMIT`, `UNAVAILABLE`, `CAPACITY`). `LIMIT` follows only a reported quota failure and is
  distinct from `CAPACITY`. The help gives the `projects --json` run-row key order (`run`, `path`,
  `agent`, `verdict`, `tokens`, `size`, `live`, `order_id`, `phase`) and explains that read-only
  runs can overlap each other and one writing run per worktree. The repository snapshot is in
  `docs/run-contract.md` (run contract 27d3474c20b4; OW-098).

- The stdout arrival record is renamed from `stdout-receipts.jsonl` to `stdout-arrivals.jsonl`
  and its stop-record key from `receipts` to `arrivals`. The stop record stays at version 2,
  and “receipt” now names only the `llm-bridge run` call lines (`RUN=`, `STARTED`, `ATTACH=`).
  Retention and gentle prune remove both file names. Older run folders are not rewritten (OW-098 D7).

### Fixed

- `uninstall --purge` can now remove the account's shared sandbox setup records when their folder
  is inside the home being purged. Busy records stay with a retry message (OW-134 D5).

- `codex-build` receives the `## Verify` command on its own line between fences. It used to stand inside a sentence, and
  a command ending in a path prefix was run with the sentence's dot, so finished work failed (OW-141).

- The test runner shadows installed Codex with a failing shim and guards bridge launches to prevent accidental Windows sandbox setup prompts (OW-134a D1).

- A web-research answer that cites a searched page as one inline Markdown link (`[label](https://…)`) is no longer
  failed with "no valid HTTP(S) reference": an evidence item counts when it is wholly a bare absolute HTTP(S) URL or
  exactly one complete Markdown link, and only its target is judged against the searched hosts. Prose around a URL
  or several links in one item do not count. A link label that looks like `file.rs:10–20` no longer trips the
  unread-coordinate check on a marked web answer. The scout prompt now asks for bare URLs (OW-112 D1).

## [0.8.5] - 2026-12-16

### Fixed

- File paths with a space, `&` or any other character Git allows no longer fail correct answers (OW-137). Advisor and
  arbiter citations are read as whole paths instead of by a list of allowed characters, which also stops an invented
  path from passing because its tail names a real file. Extra lookups are capped at 64 of each kind per answer.
- `codex-build` can report a changed file under any single-line name. The report schema refused spaces and list
  characters, so such a run left `changes` empty and finished work failed with "the report names no changes" (OW-137).

## [0.8.4] - 2026-12-15

### Fixed

- The dispatcher gate takes the order from the first conversation message of the agent transcript, not from its first
  line. Claude Code 2.1.347 sometimes writes service records before the order, and every such run was refused with
  "the order could not be read". The refusal now names the skipped record types and the host version and carries an
  `Action:` row; troubleshooting case T08 explains it (OW-136).

## [0.8.3] - 2026-11-20

### Added

- Troubleshooting guidance with stable case ids, linked from the rules core and README and available through `llm-bridge guidance troubleshooting`.
- A fifth dispatcher, `codex-arbiter`: a read-only third opinion on one disputed or irreversible design fork,
  run in one 35-minute pass. Unlike `codex-advisor` it receives the orchestrator's position and earlier advice
  runs, binds each probe to a completed command by a tag, and publishes `report.md` before an OK verdict with
  its SHA-256 in `meta.json#report_sha256`. Re-delivery and `llm-bridge report export <run> <path>` check that
  hash. `llm-bridge guidance arbiter` describes the task file; the operator sets the model with
  `llm-bridge model set arbiter <model> <effort>` (OW-097).
- A build whose sandbox refused writes inside its scope ends `FAIL` with `build-scope-write-refused`. On Windows
  the runner measures the owner and inherited rights of the refused folders before `meta.json` is published,
  stores them as `write_refusal.measurement`, and picks the `Action:` row from the result: the case T01 repair only
  for folders it confirmed, no repair when it did not confirm the case, a manual check when it could not measure.
  A `Folder check:` row shows the level (OW-092).

### Fixed

- `llm-bridge guidance` takes its topic list from the registry installed in the brand home
  (`lib/guidance-topics.mjs`) instead of a package constant, so a package older or newer than the home no longer
  refuses a topic the installed rules name (`Unknown guidance topic "arbiter"` with package 0.8.2 and a newer
  home). A home without the registry answers exit 1 with its path and `run llm-bridge update`, and
  `{{order-rules:all}}` fails on a rule whose topic is not registered instead of dropping it. The placeholder
  renderer ships in the home too (`lib/guidance-render.mjs`), so a template and the code that expands it always
  come from the same install; a home without it answers exit 1 with its path. The header-label table of
  `llm-bridge guidance order` is rendered from the installed order schema, so it now lists `codex-arbiter`
  (OW-097).

## [0.8.2] - 2026-11-16

### Added

- On Windows the launch sandbox probe now runs Python inside the Codex sandbox under the run's
  shell policy and records what it saw in `sandbox_probe.witness`: `PYTHONUTF8`, `utf8_mode`,
  the interpreter and an explicit status (`observed`, `mismatch`, `no-python`, `timeout`,
  `malformed`, `skipped`). The witness is evidence only and never changes the probe outcome or
  the verdict (OW-089 D3).

### Fixed

- `PYTHONUTF8=1` now reaches commands inside the Codex sandbox: the elevated Windows sandbox
  rebuilt the command environment and dropped the variable set on the Codex process, so Python
  still decoded files as cp1252. Every role and every resume now passes
  `-c shell_environment_policy.set.PYTHONUTF8='1'`, and the sandbox probe runs under the same
  policy (`451f88e`; OW-089 D3).

## [0.8.1] - 2026-11-15

### Added

- Each build run writes `encoding.json` with proven mojibake replacements and suspected encoding
  damage, including dirty-start inheritance (`6f51fef`, `0ee5e05`; OW-089).

### Changed

- Build runs start Codex with `PYTHONUTF8=1`, and the build prompt asks for UTF-8 reads and writes
  (`4a2e6c5`; OW-089).

### Fixed

- Proven mojibake replacements now fail a build after scope checking and before report matching,
  with rule `build-encoding-corrupted` and their own `fail-build-encoding` Action row; edits stay
  in the tree for repair in a new pass under `continue:` or acceptance if intended. Suspicions
  add a separate `Encoding:` row to successful build replies without changing status; missing or
  unusable evidence is ignored (`4e2c930`; OW-089 D1).

## [0.8.0] - 2026-11-14

### Added

- `llm-bridge advice check <value> [--json]` exposes the installed home's shared advice check
  for other projects' gates, read-only, with a stable eight-field JSON contract (`schema_version: 1`)
  and exit codes 0 (valid), 1 (invalid), and 2 (call or environment error) (Plan_68 D4/D10).
- Install, update and uninstall serialize the shared rules decision with a lock on the physical
  Codex rules directory, taken after the home lifecycle lock and held through publication or
  removal. Its fallback file is never taken over by age; dry runs take no locks (Plan_83 D2).
- `llm-bridge unlock --rules [--clear]` inspects the selected Codex rules-directory lock and
  clears its fallback file only for a verified dead holder. Live, foreign and unverified holders
  are refused; kernel-managed locks need no clearing (Plan_83 D3).
- `doctor` prints a `pending install` warning for each unfinished host, with its command,
  start time and the exact install/update and uninstall recovery commands. Targeted
  `uninstall --host` also recovers a pending-only host or a vanished host folder without
  recreating it; unreadable settings preserve the mark (Plan_83 D5).
- Terminal uninstall can retire unverified version-1 strings and references to missing
  installation records (`ENOENT`), naming each reference and its folder's existence. Consent
  is all or nothing: a mixed set containing an existing unreadable/invalid record, foreign
  incomplete/legacy inventory or pending host offers no question and directs repair instead.
  Ownership and fingerprints are rechecked before removal; refusal, EOF and non-TTY preserve
  the file, Ctrl+C exits 130 before host changes, and dry-run never asks or writes (Plan_83 D7).
- Repeating `uninstall --host` reaches the same rules decision after both the owner row and
  installation record are gone, using the retained installation fingerprint. With no live owner,
  record-free cleanup keeps the file and exits 1 if evidence is missing or contents changed
  (Plan_83 D7/D8).
- Without an installation record or host rules metadata, `doctor` inspects the rules file
  and index, shows retained-fingerprint integrity or its absence, unknown references and the
  terminal uninstall command. A file owned by another live installation is identified as such,
  without a leftover integrity verdict or cleanup advice (Plan_83 D7/D8).

### Changed

- The Codex rules index `.llm-bridge-rules.json` is version 2: `records` holds absolute
  installation-record paths, `legacy` preserves version-1 host strings as hints, and optional
  `retained` entries preserve a kept file's path and installation fingerprint after its last
  owner leaves. Version-1 indexes are read as legacy; ownership is read only from installation
  records, never inferred from host strings (Plan_83 D1/D8).
- Install/update publish a per-host `pending` mark before changing installed files or hooks.
  Only that host's completing publish clears its mark; another host can finish its own work
  without clearing foreign intent, which keeps that home's rules ownership unknown
  (Plan_83 D4/D5).
- Uninstall removes the shared rules file only when no other owner or unresolved reference
  remains and its bytes match a recorded or retained installation fingerprint. Unknown
  references keeping the file after the last live owner leaves now cause exit 1, including
  purge and dry-run, where these cases previously returned 0; with a live owner they are
  reported without changing the rest of uninstall's result. Yes to this home's inventory
  question also feeds its rules decision, never another home's evidence (Plan_83 D6/D7/D8).

### Fixed

- On 2026-11-12 uninstall left the Codex rules file behind because the registry held three vanished
  probe folders while `doctor` said `[ok] ... 4 owners`. Doctor now separates file integrity,
  verified owners from installation records, unknown references and detached records; matching
  file bytes cannot make an unverified owner count healthy (Plan_83 D1).

## [0.7.0] - 2026-11-12

### Changed

- To give the package one name across hosts, `@lyupro/codex-bridge` is now `@lyupro/llm-bridge`,
  invoked as `llm-bridge`, with home `~/.lyupro/.llm-bridge/` and `LLM_BRIDGE_*` environment keys,
  including `LLM_BRIDGE_HOME` and `LLM_BRIDGE_RUNS_ROOT`. Host commands use `/llm-bridge:*`,
  host folders use `agents|commands|rules/llm-bridge/`, and the Codex rules file is
  `~/.codex/rules/llm-bridge.rules`; dispatcher agents remain `codex-*` and `CODEX_HOME` is unchanged.
  This is a clean break: the new package does not recognize `codex-bridge` or `codexb` as commands
  or read `CODEX_BRIDGE_*` or `CODEX_RUNS_ROOT`. Existing run records under `~/.claude/codex-runs`
  remain readable as legacy data and are left untouched (Plan_82 D1-D3).
- Migration is an operator checklist, with no migration code in the new package: run the old
  package's `codex-bridge uninstall`, remove it with `npm uninstall -g @lyupro/codex-bridge`,
  then run `npm install -g @lyupro/llm-bridge` and `llm-bridge install`. Transfer all non-image
  files from the old home: seeded `config.json`, `conventions.md`, `config.json.bak-*`,
  `.host-contract.json`, and all of `state/`. Verify the same pins and contracts with
  `llm-bridge doctor` without a new probe; remove the old home last, only with explicit approval.
  The old npm package is deprecated in favor of `@lyupro/llm-bridge`. Moving legacy run records
  is a separate, later `llm-bridge runs move` step (Plan_82 D2-D3).
- A scout order with no web-research question, completed web searches and no commands now names the `[web-research]`
  marker instead of `stderr.log`; its Action row offers no paid `retry:` and directs the orderer to
  mark the questions and use a new order id. Marker refusal is now the general `question-kind-marker`
  rule, replacing `question-context-marker` (OW-084).

### Added

- After two consecutive empty resumes, failed replies offer a ready `retry:` line and ask for
  the original order file again to repeat the pass on a fresh thread (OW-066).
- Advisor orders can name the plan's decision ledger with `decisions:`; the `already_decided`
  answer field and first-row `Already decided:` state show whether the question was decided.
  Resume keeps the frozen ledger, and attach refuses a different ledger (OW-083).
- Scout questions can use the orderer's `[web-research]` marker, with completed searches and returned
  hosts recorded across the resume chain in `meta.json#web_searches`. Each web answer must cite an
  HTTP(S) URL on a returned host; when search results carry no URLs, `binding: unavailable` permits
  any absolute HTTP(S) URL (OW-084).

## [0.6.26] - 2026-11-04

### Added

- Two sessions need an explicit writing boundary: `guidance concurrency` now explains two
  sessions in one repository and a separate worktree for a second writer (OW-080).

### Changed

- On 2026-11-04 the worktree witness told one session that another session's edits were its
  own. It now reports paths without claiming who changed them and no longer orders a revert
  (OW-080).
- To prepare for a later rename without changing what users see, the package name, home folder
  name and resolver env keys now come from one module (Plan_82).

### Removed

- Because `sweep` only announced its rename to `unlock`, it now gets the plain unknown-command
  answer (Plan_82).
- Because the pre-0.5.0 layout was retired in 0.5.0, update and uninstall (including `--purge`)
  no longer remove its per-host installation record in `agents/codex` or the emptied
  `agents/codex` and `commands/codex` folders. Hosts still carrying them keep those leftovers;
  `doctor` ignores them, and installation records are read only from the package home (Plan_82).
- Because hooks moved into the package home, hooks under `agents/codex/hooks` are no longer
  recognized as package hooks (Plan_82).
- Because seeded files already live in the package home, install no longer moves
  `run-config.json` and `conventions.md` out of `agents/codex`; hosts still carrying those old
  copies keep them there (Plan_82).
- Because guard logs moved into package state, update no longer retires the three old guard
  files in `~/.claude/logs`; hosts still carrying them keep those files (Plan_82).

### Fixed

- Eleven honest build runs failed only because a letter from another project arrived during
  the run. A build no longer fails as out of scope for a new hashed untracked file arriving
  in a folder configured by `environmentNewFilePaths`, unless the order's scope matches it;
  editing or deleting an existing file stays judged as work (OW-079).
- Six honest runs failed on two more of Claude Code's own files under `~/.claude`. The
  `plugins/plugin-directory-cache-v2.json` and `plugins/store/cc-plugin-agents-md_builtin-*.json`
  patterns are now environment paths (OW-079).

## [0.6.25] - 2026-10-28

### Added

- `doctor`'s `homeImage` row compares the home's image files with the package of the running
  command, because on 2026-10-21 a newer clone's home broke guidance beside the older global
  CLI while the recorded installation version still matched. Differences are `fail`, count
  in the exit code and name `codex-bridge update --force` run with this same command as the
  repair; seeded files and state are excluded so operator edits do not trip it (OW-072).

### Fixed

- A measured `turn.failed` output-limit sample now stays `FAIL` with an Action to narrow
  the order or lower the role's effort, then repeat once with `retry:` carrying the revised
  task, or a new order id; never resume. On 2026-10-28 reasoning spent two advise passes'
  whole output budget, and the generic FAIL reply sent a resume into the same ceiling (OW-078).
- Runs without a usable result whose last terminal turn Codex failed no longer offer or
  accept `resume:`, and cannot recover automatically, regardless of the reason text.
  Resume succeeded 1/4 after Codex-failed turns versus 4/4 after runner deadline stops;
  the gate reads frozen `events.jsonl`, covering 0.6.24 and earlier records without migration,
  and its refusal names `retry:` instead (OW-078).

## [0.6.24] - 2026-10-27

### Added

- The order gate refuses a dispatcher proven absent from the session's agent listing with
  `dispatcher-not-loaded` and `restart-window`: restart the window and repeat the same order
  unchanged, never hand it to the next executor or do it yourself. On 2026-10-21 the host's
  "Agent type not found" error had no Action row and sent the order to the fallback Claude
  on the operator's quota; the check runs before model and grant checks, leaving unproven
  listings unchanged (OW-071).
- `doctor`'s `sessionAgents` row names witnessed sessions whose listing proves a dispatcher
  absent, advises restarting any such window still open, and reports verified, not-verifiable
  and skipped counts. It replays transcripts modified within nine days: the operator chose
  that window on 2026-10-27 after all 30 days (1.9 GB) cost 13.6 seconds. It never affects
  the exit code, because a closed window must not fail `doctor` (OW-071).

### Changed

- `doctor`'s `agents` row now says it checks only definition files on disk and points to
  `sessionAgents` for session loading; on 2026-10-21 matching installed files concealed
  a window that had not loaded the dispatchers (OW-071).

## [0.6.23] - 2026-10-26

### Fixed

- Order-gate refusals lacked the Action row required by the 0.6.22 rules core, so every free
  hook refusal sent the orchestrator to the operator. Each now ends with the `usage` row;
  refusals inside diagnostic catches can no longer be swallowed, and a static guard covers
  the hook's `deny` calls (OW-077).

## [0.6.22] - 2026-10-26

### Changed

- Every non-OK reply and every pre-start refusal carries exactly one `Action:` row naming the
  orchestrator's next step. The rules core replaces its per-status bullets with one generic rule,
  so new outcomes no longer add core text. Readiness and availability refusals no longer have a
  free second line; inline repairs are labelled `Fix:`, and an unknown run status now fails loudly
  (OW-075).

## [0.6.21] - 2026-10-26

### Fixed

- A model-at-capacity failure now has its own `CAPACITY` verdict with exit code 6, instead of
  a generic `FAIL` with a ready `resume:` on the same overloaded model. It is recognized only
  from the measured final `turn.failed` sample (`^Selected model is at capacity`, codex-cli
  0.160.1, measured 2026-10-26). Its reply names the action and offers no ready grant;
  `resume:` is refused, and a second consecutive capacity retry is refused as
  `capacity-repeated` (OW-074).
- An order's repository comes from the task file's git worktree, not the dispatcher shell's directory;
  an optional `repository:` label must name an absolute existing directory with the same git root
  (a subdirectory is allowed). Symlinked task files are resolved, ignored and untracked files count,
  linked worktrees stay distinct, and inherited `GIT_*` variables are ignored (OW-073).
  Rule `repository-source` refuses a conflicting label as `mismatch` with both roots, a missing
  required label as `label-required`, and git discovery errors as `discovery-failed`.
  Grants (`continue:`, `retry:`, `resume:`) keep their repository: `grant-mismatch` refuses a named
  run recorded for another repository before attach. Resume and automatic recovery reject frozen
  inputs whose `worker.json#repo` differs from `status.json#repo`: both answer `inputs-unusable`
  with the reason `repo-mismatch`. The PreToolUse order gate checks the same resolver before its grant
  pass and dispatch, reads owner history from the resolved repository instead of the hook's cwd,
  and denies a recognized call whose task file cannot be read. These refusals spend no quota.

### Changed

- **Breaking:** A task file outside git (for example in a session scratchpad) now requires
  `repository:`; a direct runner call piping the task on stdin also requires it. The label must name
  an absolute existing directory; a non-git directory is still accepted as is (OW-073).

## [0.6.20] - 2026-10-21

### Added

- The `adviseDeadline` doctor row groups advise deadline stops by recorded budget and warns
  after three healthy slow passes on the current budget in 30 days, suggesting the 45-minute
  fallback without failing doctor or changing its exit code (Plan_80 E32, E35).

### Changed

- `codex-bridge guidance budget` prints the budgets in force on this host with their source
  (package or host config); docs no longer repeat budget numbers outside one package-defaults
  example checked against the registry (Plan_80 E38, E39).
- The default `advise` budget of `codex-advisor` is now 35 minutes instead of 25, because healthy
  slow advise passes were killed by the 25-minute deadline and had to be resumed by hand
  (Plan_80 E32); a host that pins `budgets.advisor.advise` in its config keeps its value.

## [0.6.19] - 2026-10-20

### Added

- `npm run check:open-work` fails when one plan gives two decisions the same id; each whole
  plan is scanned, because later decisions are appended outside the decision section (Plan_80 E29).

### Changed

- The refusal for a foreign-family `CLAUDE_CODE_SUBAGENT_MODEL` explains that its source is unknown,
  directs removal or a pinned-family value wherever it is still set, and requires a full restart of
  each affected Claude Code session. A running session keeps a key removed from `settings.json` env;
  the old remedy sent an agent looking in the operating-system environment instead.
- Silence-based stopping is permanently retired for every role and phase (Plan_80 E25).
  The watchdog only records in `shadow` or is `off`, with reason `stopping-retired`;
  the record shape is kept and the runtime refuses `armed`. Stalled passes reach their
  deadline and can be continued with `resume:`.
- Doctor's `silenceCalibration` and `silenceWatchdogShadow` rows are diagnostic only:
  threshold breaches and false stops are `ok`; warnings are limited to scan errors,
  faults, unknown versions, or armed records.

### Removed

- The dead silence stop path — the runner's kill branch, `status.json#stopped_by_silence`,
  the `silence` stop trigger and cause, and the silence verdict reason — is removed;
  the watchdog's `check()` returns nothing and the runner never reads it (Plan_80 E28).

### Fixed

- Continuation pauses are measured inside their own pass window using
  `pass_longest_quiet_gap_ms`, rather than across the shared parent thread. The two
  continuations previously reporting 2532874 ms and 1185138 ms now report about 52 s
  and 51 s, respectively (Plan_80 E25).

## [0.6.18] - 2026-10-20

### Fixed

- Run records (`status.json` and `meta.json`) and home state files are published whole through a flushed temporary
  renamed over the target, with bounded retries and cleanup limited to the writer's own temporary. After a crash
  or power loss readers see either the previous version or the new one, never a torn record. On Windows a power
  loss may roll the last write back because Node cannot flush the parent folder; readers repair a `running` run
  with a dead pid to `finished` when `meta.json` records a verdict, or `abandoned` without it.
- An abandoned run with a dead runner and no `meta.json` is closed by one publication of `meta.json` with the full
  reason, then one update of `status.json`, with no intermediate `failed` state. The final bytes are unchanged.
- A runner crash is never answered without a recorded verdict. If recording the crash fails, the boundary reads
  `meta.json` again and answers from a verdict that reached disk. Without one, the worker writes no `reply.txt`,
  leaving the launcher to record its death; the launcher prints a FAIL naming the run folder. "Crashed before
  creating the run folder" is reserved for crashes with no run folder.

## [0.6.17] - 2026-10-18

### Added

- A failed read-only pass (`codex-scout`, `codex-review`, `codex-advisor`) can be continued in its own Codex thread
  with a `resume: <run folder> — <reason>` grant in the task-file header, instead of `retry:`, which starts a fresh
  thread that rereads everything. The resumed pass reuses the frozen task, options, paths and verification of the
  named run, gets its own run folder with `resumed_from` in `status.json`, and keeps the task body as
  `resume-note.md`. It is allowed only for the last run of the chain after a finished non-OK verdict, with the
  Codex process proven stopped and the thread unchanged since; a failed reply prints the ready `resume:` line when
  these hold. A resumed run whose own turns were not given a read-only sandbox fails.
- Every run records when each Codex stdout line arrived, how the Codex process stopped, and the commands and
  silence open at that moment. A FAIL without a result now says why the run stopped in its reply.
- A silence watchdog for advisor advise passes, with a threshold calibrated from successful runs, runs beside the
  deadline in shadow mode: it records when it would have stopped a run and interrupts nothing. The automatic single
  continuation of a stalled pass is built behind its own switch and stays off. `codex-bridge doctor` reports the
  Codex session log format, the watchdog's would-be stops, recovery-budget drift and the gates for enabling the
  automatic continuation.
- Every rule a judge applies to a filled answer after the run is stated in that agent's prompt, from one catalog
  that also produces the rejection text (advisor, scout and build). Each prompt also lists the string limits its
  output schema enforces. Before this, an advisor pass could be rejected for rules its prompt never mentioned, such
  as a cited line range past the end of a file or an unlisted option described in under 40 characters.

### Changed

- `codex-bridge guidance advisor` and `guidance records` explain `retry:` against `resume:` and how to read resumed
  runs. The rules core installed into the Claude Code host carries the same one-line distinction; run
  `codex-bridge update` to refresh it.

### Fixed

- A recorded verdict survives a runner crash that happens after it was written, and the reply is rendered from it.

## [0.6.16] - 2026-10-14

### Changed

- `codex-bridge guidance order` now prints every rule the runner, the order gate and the dispatcher enforce on a
  task file, under "Rules the runner enforces", straight from the registry that also builds each refusal. A rule
  could previously be enforced without being described anywhere, and an orchestrator learned it only from a
  refusal. The topic's own text keeps the examples and the meaning of the grants, not copies of these rules.
- The rules core installed into the Claude Code host now says to run `codex-bridge guidance order` before every
  task file. Run `codex-bridge update` to refresh the installed core.
- The `records` topic describes `task.md` (the assembled input Codex receives), `raw.log` (optional transport
  evidence) and the required fields of `review.json`. The list of shell-unsafe sequences in `order` is printed
  from the code that refuses them, not copied by hand.
- The dispatcher prompts and the dispatcher gate take their instructions from one catalog, so the reason a call is
  denied is a phrase the dispatcher prompt already contains. Installed prompts change wording after
  `codex-bridge update`; the gate's refusal texts are unchanged.

### Fixed

- The test-time check that every refusal text comes from the registry can no longer lose a violation when its
  journal cannot be written: the process stops with exit code 70 and leaves a marker the test runner fails on.
  This affects only the package's own test suite.

## [0.6.15] - 2026-10-12

### Fixed

- The `codex-bridge guidance order` topic and the instruction given to Codex itself now name all six folders a
  build scope may never include, `.omc/` among them. Both had dropped it, so an orchestrator could be refused for a
  folder its guidance never mentioned, and Codex was never told the folder was off limits. The scope check, the
  verdict and the Codex instruction now share one list, and a repository test fails when any complete list in the
  docs falls out of step with it.

## [0.6.14] - 2026-10-11

### Added

- Install and update place an always-loaded delegation core in the Claude Code host's
  `rules/codex-bridge/core.md`: under `~/.claude/` for user scope or `<project>/.claude/` for
  project scope. It has no `paths` frontmatter and stays within 2,400 characters, so the short
  contract reaches every session without loading all the detailed guidance. This is separate
  from the Codex execpolicy file. Uninstall removes package or recorded core bytes and the empty
  package subfolder; edited or unknown files and links are kept and named, and the host's own
  `rules/` folder stays.
- The `doctor` row `claudeRules` checks the installed core against the package: missing or
  differing bytes are `fail`, with `codex-bridge update --force` as the remedy; before installation
  it is `warn`. A deleted or edited core previously left the installation looking healthy.
- An observing `InstructionsLoaded` hook records session-start core paths and hashes in
  `<home>/state/load-witness.json` without blocking host actions. The `doctor` rows
  `claudeRulesLoad:<host version>` require the latest load at this owner's exact core path to
  match the package hash, using the version from that same session's transcript. Missing, stale,
  unreadable or oversized evidence is `warn`, never proof of a load failure; open a new Claude
  Code session and rerun `doctor`. A newer differing or oversized load cannot be cleared by an
  older match, and core reads are bounded to 7,200 bytes plus one overflow byte.
- Each run row in `codex-bridge projects <project> --json` includes `path`, the absolute run
  folder, so orchestrators can find earlier artifacts and write an `advice:` address without
  deriving the run store from the package's installation directory.
- Maintainers prove before a release, with
  `npm run release-check:rules-load-claude -- --model <model>`, that both `claude` on `PATH` and
  the VS Code extension's binary load a real project install's core. The script lives in the
  repository and is not part of the npm package. Each target gets an isolated throwaway project; its exact core path, frozen hash and session host
  version must match, and the check guards the operator's installation and cleans up its trees.
  Attempts are saved to `docs/audits/release-checks/rules-load-claude.json` by default. Exit 0
  means both targets verified, 1 means a failure, and 2 means inconclusive without a failure;
  missing evidence blocks the release, and an oversized core fails it. The check does not start
  Codex, because the earlier manual check raised a UAC prompt while trying to measure Claude.
- `doctor` probes `sandbox:read-only` and `sandbox:workspace-write` sequentially before an
  order first discovers a dead Codex sandbox: `ok` means alive, `fail` means dead with exit 1,
  and inconclusive or unsupported checks are `warn`. Both a dead-sandbox row and an order's
  pre-start refusal print the diagnosis from Codex's sandbox log and `setup_error.json`, because
  the TradeForge refusal said only "setup refresh had errors" while the log named a locked
  runtime file. Only lines attributed to the probe justify a repair signature for a locked
  runtime file or corrupt deny-read state; other evidence stays raw with "No verified repair
  signature". Unreadable logs do not change the verdict, and the package does not repair the host.

- `codex-bridge guidance [<topic>]` prints the package's detailed rules for one topic; without a
  topic it lists `order`, `advisor`, `budget`, `records` and `concurrency`. The rules core sends
  the orchestrator here before it writes a task file and tells it to stop and show the output if
  the command fails, so orchestrator prompts need no change. Text comes from the installed home
  rather than the clone, because the seeded-config incident exposed that difference; unknown
  topics or extra arguments exit 2, and an unreadable topic exits 1 and names `codex-bridge update`.

### Changed

- **Breaking for orchestrator prompts:** `UNAVAILABLE` now means a measured sign-out, not a
  missing `codex` on `PATH`. A lookup miss is checked again after about a second; a second miss
  is a free pre-start refusal starting "Codex CLI readiness unconfirmed", with exit 1 and no
  run folder. Migration cost: replace the missing-CLI skip rule with checks of `codex --version`
  for up to about two minutes, then repeat the same order exactly once if it answers. Otherwise,
  or if that repeat gets the same refusal, hand the order to the next executor and name the
  handoff in the summary; no second repeat. An npm update briefly rewrote the Codex shim and
  caused an orchestrator to drop the bridge for the whole session.

### Fixed

- **Breaking for operators:** update refuses an unrecorded file at a newly planned path instead
  of silently overwriting operator text, including the host rules core. The refusal names the
  `unowned` path. Migration cost: review that file and use `--force` only if replacement is
  intended; identical bytes are adopted without it. The existing migration for the package's
  Codex rules file remains available to records from before rules were recorded.
- Sandbox checks are bounded, and an inconclusive read-only check skips the workspace-write
  check so a timed-out setup cannot race another probe. `codex --version` is also bounded.
  Diagnosis reads only regular files in a real `.sandbox` folder, rejecting linked folders,
  linked logs and special files that could redirect evidence or hang before a probe starts.

## [0.6.13] - 2026-10-08

### Added

- `codex-bridge runs move [--dry-run]` moves run records from `~/.claude/codex-runs/` to
  `~/.lyupro/.codex-bridge/runs/`. It refuses while a run is live, copies every record, verifies
  each file by SHA-256, imports the old repository's `codex-runs` git history, and writes
  `state/runs-root.json` last. Only this command writes the move record. It offers to remove the
  old folder only when every file in it has an identical copy in the new store. Like
  `uninstall --purge --dry-run`, a dry run names every refusal and still shows the counts, since
  some project is nearly always running when the operator plans the move.
- A finished run autocommits its own folder and the project marker when the git repository top
  is the run store or package home. It never commits into a foreign repository such as
  `~/.claude`, and a commit failure does not change the run verdict. On 2026-10-07 run records
  left thousands of uncommitted files in that foreign repository; a session-close gate listed
  each one.
- Paths under a retired run root are refused before anything is opened or created, including
  `advice:`, `codex-bridge read`, `stop`, and a stale `CODEX_RUNS_ROOT` in the launcher. The refusal
  names the equivalent new path; nothing is remapped and no quota is spent.
- The `repository:` task header must name an existing absolute directory without any path
  segment ending in a dot or space.

### Changed

- The default run root is now `~/.lyupro/.codex-bridge/runs/` after a move or on a fresh install
  where `~/.claude/codex-runs/` does not exist. A trimmed, non-empty `CODEX_RUNS_ROOT` takes
  precedence; otherwise an existing old folder remains the root while the move is pending.
- The `doctor` `runsRoot` line shows the selected root, its source, and warnings for a pending
  move, an old folder still present, or a root inside a foreign git repository. `.git` is not
  counted as a project.
- Run records are user data. Uninstall and `--purge` preserve the package home's `runs/` folder
  and the old `~/.claude/codex-runs/` folder.

## [0.6.12] - 2026-10-07

### Added

- `codex-bridge inventory confirm [--scope user|project] [--host <path>] [--dry-run]` lets the
  operator declare that the recorded hosts are all the hosts using this home. An old installation
  record migrated to format 2 without a terminal stays `inventory: incomplete`: later updates do
  not ask again, and since 0.6.11 every dispatcher model observation leaves the pin undetermined.
  The package cannot prove that no unrecorded host uses the home; only the operator can.
  The command shows the home, recorded host roots and Codex rules registry hints, marking missing
  folders because the registry can retain deleted scratchpads. Enroll an unlisted host with
  `codex-bridge install --host "<path>"` before confirming. A terminal "yes" changes only
  `inventory` to `complete` and removes `legacy`; owners, fingerprints and every other field are
  left as read. This permits ordinary shared-image cleanup when the last recorded host uninstalls;
  it does not record a model match or clear a violation. No, EOF or a non-TTY exits 1 without changes;
  Ctrl+C exits 130; a valid dry run shows the declaration without writing and exits 0. Confirmation
  and an already-complete inventory without `legacy` exit 0. The `doctor` owner rows and the
  incomplete-inventory pin reason now name this command.

### Changed

- `doctor` judges handback witness and dispatcher model state for every host whose dispatchers
  ran in the last 24 hours. On 2026-10-07 two VS Code windows ran 2.1.291 and 2.1.292: an observation
  on the non-newest host appeared only as history, and a model violation there would have printed
  `ok`. Active witness violations identify their host with `host <version>:`, and each active
  host's model entries have their own rows with that prefix. A model `fail` on any active host
  reaches exit code 1. Older unresolved entries remain in one history sentence, without active
  warning rows. The newest-host selector still serves contracts, `otherHost:*` and install.

### Fixed

- Dispatcher model rows no longer print a doubled period after a pin reason: the live `doctor`
  output had added its own period to a reason that already ended with one.

## [0.6.11] - 2026-10-07

### Changed

- **Breaking for orchestrator prompts:** the order gate refuses an explicit `model` on a dispatcher
  call, even one matching the installed pin or `inherit`. Migration cost: drop `model` from dispatcher
  calls in orchestrator prompts; the installed agent definition owns that setting. It also refuses a
  foreign-family `CLAUDE_CODE_SUBAGENT_MODEL` on hosts where the environment overrides the pin
  (before 2.1.251, or with `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` from 2.1.257). Unknown host versions or
  unparseable families are left to the stop observation. These checks precede prompt and grant exits,
  so a continuation cannot bypass them.

- **Breaking for orchestrator prompts:** a dispatcher call is exactly one line, `task file: <absolute
  path>`. The order — `order id`, `scope`, `scope new`, `phase`, `continue`/`retry`, `slug`, `effort`,
  `changeset`, `repository` — goes in the header at the top of that file, and the dispatcher runs
  `codex-bridge run --agent <type> --task-file "<path>"`. Any former label in the call is refused for
  free with "moved to the task-file header" and the agent's header template. Migration cost: move the
  label lines from the call into the task file's first lines. A task-file path containing `$`, `\\` or a
  final `\` is refused, because the shell would rewrite it inside the command's double quotes and the
  runner would open a different file than the one the gate checked; write it with forward slashes.

- The four dispatcher prompts share one protocol section rendered at install from the same command
  assembler the order gate uses: the call is `task file:` only and the command is
  `codex-bridge run --agent <type> --task-file "<path>"`. The hand-written label-to-flag tables and the
  instruction to add a continuation flag are gone; the header labels are listed in each agent's
  description. Migration cost: none beyond `codex-bridge update`, which reinstalls the prompts. A
  first call that prints no `RUN=` line (a refusal or `UNAVAILABLE`) is itself the dispatcher's answer.

- A dispatcher call contains only exact `label: value` lines from the agent's input registry, in any
  order, with blank lines allowed. Prose, unknown or another agent's labels, decorated or hyphenated
  spellings, `--flag value` lines, duplicates, empty values, missing required labels, placeholders,
  relative task-file paths and shell-unsafe values are refused for free before the dispatcher starts.
  The refusal names the line, the exact spelling and every label of the agent, and says "Free text
  belongs in the task file." Of 405 measured past calls, 47 began with prose, 112 carried lines outside
  the registry, 18 passed values as `--order-id x`, and 1 duplicated a label.
  Migration cost: a call written in an older form gets one free refusal naming the fix.

### Added

- The reply guard observes `message.model` in the dispatcher's assistant transcript entries at
  `SubagentStop`, before its handback exits, and compares model families against the installed
  contract agreed by every recorded owner. On 2026-09-25 a hook's `(inherit)` label was mistaken for
  the model used, and the VS Code panel showed the parent model while transcripts showed the pinned
  family; neither display is model evidence. A mismatch raises an alarm in the same turn and enters
  `state/dispatcher-model.json`.
  The order gate warns on every later call of that dispatcher type until a later match on any host;
  uncertainty does not clear the warning. It warns rather than refusing work for a leak whose cause
  may be another hook or the host.
- `doctor` reports `dispatcherModel:<type>` rows for the current observed session host: the latest
  violation is `fail` with exit 1, an undetermined observation is `warn`, and a match is `ok`, including
  recovery after a violation. No observations is `ok`; recovered incidents and other hosts remain
  history, without a permanent warning. An incomplete, unreadable or disagreeing installed contract
  makes the comparison undetermined, rather than guessing which agent definition the host selected.

### Fixed

- The handback witness keeps per-cause observations and violation history without a permanent
  warning. Only later evidence disproving that cause clears it, and only the current observed session
  host contributes active warnings. Intercepted handbacks, including refused attempts, are not proof
  of recovery. Existing witness files migrate on their next write: old untyped alarms become
  `legacy-untyped-unverified` history, not confirmed violations; `doctor` reads them without rewriting
  the file. This fixes the 2026-09-27 case where clean handbacks on a newer host still left an old alarm
  as the only visible signal.
- A subagent stop without `agent_type` alarms only with dispatcher evidence bound to that stop:
  healthy, active dispatcher-gate state or an assistant Bash call running the standalone runner command
  for a registered role. The 13 older alarms across nine host versions lacked that evidence. Without
  it, a stop is undetermined, neither an accusation nor recovery, and a command's `--agent` does not
  invent the missing host type.

- The reply guard identifies a dispatcher's run by a receipt — the run folder the runner itself
  printed to that dispatcher, recorded once by the dispatcher gate — instead of the order id in the
  call or the newest run on disk. A reply naming another folder, a reply with a verdict but no
  receipt, and two different folders reported to one dispatcher are blocked; the last one also turns
  the handback into a `FAIL`.
- `changeset:` reaches the runner, so `base:<branch>` and `commit:<sha>` review the requested changes
  instead of silently reviewing uncommitted work.
- `scope-new:` is refused with the exact `scope new:` spelling; it can no longer be dropped or read as
  `scope`.
- A `Repository root:` line is refused before the haiku dispatcher starts. It used to make the
  dispatcher prepend `cd … &&` and leave without delegating.

## [0.6.10] - 2026-10-04

### Added

- `UNAVAILABLE` is a status of its own, with exit code `5`. Before any quota is spent, a bounded
  `codex --version` and `codex login status` tell a missing or signed-out Codex from an unclear answer.
  Only a missing or signed-out Codex refuses as `UNAVAILABLE`, without a run folder. After the start,
  only a measured sample (a final `401 Unauthorized` turn failure) ends a run `UNAVAILABLE`. Any other
  error stays `FAIL` with its raw text, so a lost subscription is never mistaken for a failed task.
- A failed pass can be repeated once: `retry: <failed run> — <reason>` in the task header, with `--continue`.
  The retry is accepted only for the last run of the chain, with a finished non-`OK` verdict and a worker
  proven dead. It keeps the order id, agent, phase and continuation base, and does not spend another
  continuation of the order. The reply says `Attempt: N of this pass`. Refusals met at a failed last run
  print a ready `retry:` line.
- One order id admits one paid worker. A launcher takes a kernel-held claim on the project's run store and
  the exact order id (named pipe on Windows, abstract socket on Linux). It holds the claim until its worker is
  registered, and the worker admits itself under the same claim before Codex starts. A second launch of the
  same order attaches to the first run instead of paying again. A claim that stays busy for 60 seconds is a
  free refusal, never a second start. On 2026-09-24 two launchers of one order started 2.8 s apart and
  both paid.
- A scout question can be marked `[context-only]` by its orderer. Such questions are about startup
  context and pass without commands. An answer must cite `startup:<source>`, and a repository `path:line`
  read by no command fails as an unread address. `questions.json` records `{id, text, kind}`.
- The build reply adds a `Flags coverage: incomplete` line when the start content of a file could not be
  judged. The status stays as it is.

### Changed

- Every runner exit code comes from one table, and a guard ties it to the docs and the prompts:
  `0` OK, `1` FAIL, `2` usage error, `3` LIMIT, `4` still running or no run (`--no-wait`), `5` UNAVAILABLE.
- Service lines of a task file live only in its header: consecutive `advice:`, `continue:` and `retry:`
  lines from the first line. One parser serves the runner, the task hash and the `order-gate` hook. The task
  hash covers the body only, and new runs record `task_hash_scheme: 2`. A label line below the header that
  looks like metadata is refused for free, with its line number and the repair. **Orchestrators that write
  `advice:` further down a build task must move it to the top.**
- TODO, FIXME, skip and only flags judge only the lines a build run added. Before the run, the start content
  of every dirty and untracked file is recorded, and only that run's additions are compared. Before this
  change, a run was accused of markers it found in the tree.
- A scope refusal names the flag the pattern came from (`--scope` or `--scope-new`). When git cannot list
  the folder the run started in, the refusal says so instead of claiming a tracked file does not exist.

### Fixed

- A grant line no longer changes the task hash, so a run named in `continue:` is found again under a new
  order id (it used to answer "the current last run is none").
- An order owned by a run from before the task header is refused truthfully, not as a different task.
- `codex-bridge read` on a run refused before Codex started now names that refusal. It no longer says
  the run predates the event stream.
- A reply no longer repeats its verdict (`OK — OK —`) when the model began its own summary with one.
- An unparsable scope pattern is named in its refusal instead of printing `undefined`.

## [0.6.9] - 2026-10-02

### Added

- `uninstall --purge` can remove operator data and the home folder after one preflight under the lifecycle lock:
  no live runs, a readable installation record and no other recorded owners, before permissions, hooks or files change.
  A live run is named with its stop command; an unreadable run folder refuses because it cannot be proven idle.
- Purge asks separately whether the host inventory is complete and whether it may remove the listed operator data,
  because a record cannot prove that nobody else uses the home and inventory consent is not deletion consent.
  Without a terminal both answers are no; a refusal or cancellation changes nothing.
- `uninstall --purge --dry-run` reports every refusal together and lists removals under
  `If you confirm both questions:`, so an inspection never implies consent. It takes no lock and asks no questions;
  refusals and unsafe entries exit 1, while the two pending confirmations alone do not.
- The "Uninstall and purge" section in `docs/overview.md` explains removal and its limits, because a run can start
  during purge and Node cannot prevent an ancestor being swapped between its check and removal.
- The installation record keeps one owner per host sharing the home, because installing a second host used to erase
  the first host's record. A new home starts with a complete inventory; an old record cannot prove all its owners.
- Interactive install and update ask once whether this host is the home's only owner when migrating an old record
  or recording a pre-existing image, because those transitions leave other users unknown. Uninstall asks again when
  the last known owner of an incomplete inventory leaves; no keeps the image, and Ctrl+C cancels before changes.
- `doctor` prints `host files` and `home owners` lines showing package files and hooks, files uninstall would keep,
  recorded hosts and inventory completeness, because "not installed" had hidden files in an unrecorded host.
- The `doctor` line `owners in sync` names hosts verified against an older shared image and gives their update commands,
  because a warning printed only during install was easily lost. It reports recorded verification, not a fresh
  inspection of those hosts, and an incomplete inventory never reads as all in sync.
- Install, update and uninstall take the home's lifecycle lock before their first read, because concurrent hosts
  could interleave image copies and record writes. Windows uses a named pipe and Linux an abstract socket released
  by the kernel when the holder dies; macOS uses a lock file requiring explicit recovery. Dry runs take no lock.
- `codex-bridge unlock --lifecycle` shows whether the home is free, held or unverified, with the holder's command,
  host and pid when available, because a busy-home refusal previously pointed to a command that did not exist.
- `codex-bridge unlock --lifecycle --clear` removes only a proven-dead holder's macOS lock file, because automatic
  takeover could remove a live or replacement holder's lock. Windows and Linux have no lock file to clear.
- Every command and its actions answer `-h` and `--help` from one command registry, because separate usage text had
  omitted model actions and subcommands refused help. A flag that needs a value still refuses `--host --help`.
- The model table ends with `codex-bridge model set <role> <model> [effort]` and `codex-bridge model list`, because
  the profiles alone did not tell the operator how to change one.

### Changed

- Install and update bring other recorded hosts' package files and hooks along with the shared image, even when the
  initiating host is already current, because those hosts had kept old agents without the guards the new image needs.
  A host left behind is named with its update command and makes the command exit 1.
- Other hosts' edited, missing or linked files remain conflicts that the initiating host's `--force` cannot override,
  because replacing the shared image must not erase another host's edits. Synchronization leaves permissions, seeds
  and Codex rules ownership alone; unreachable host roots are named rather than created.
- `uninstall` removes only the departing host's owner entry while other hosts still use the home, because removing
  the whole record and image had broken their installations. The shared image goes only after the last owner's
  hooks are gone and the inventory is complete or the operator confirms nobody else uses it.
- The installer and uninstall touch only declared files in the package home, because undeclared writes and copied
  removal lists had left files that removal could not account for.
- Ordinary `uninstall` and its dry run use one home removal plan, and the real summary counts actual outcomes and
  distinguishes an owner removed from a record removed, because planned removals were reported as completed even
  when files stayed. Folders are removed only when empty, never recursively.
- Ordinary `uninstall` names each operator file it keeps for `--purge`, such as `config.json` and `conventions.md`,
  because a hand-written preservation sentence missed files. Runs in `codex-runs` remain outside both uninstall
  and purge.
- Advisor default budgets are now 10 minutes for `scope` and 25 minutes for `advise`, because measured advise runs
  approached or exceeded the previous 15-minute deadline.
- Worktree snapshots use format v2 with exact file names, because quoted and trimmed legacy names could change the
  verdict. A legacy clean snapshot still reads as clean; missing, damaged or incompatible snapshot pairs fail the
  verdict rather than count as a clean tree, including a run started before and judged after this format update.

### Fixed

- `uninstall` recognizes host files and hooks by the package's marks and deletes files only when content matches
  that host's recorded fingerprint or the current package, because edited agents were lost and unrecorded hosts
  could not be cleaned safely. Edited, unknown and seed files, links and unreadable entries are kept and named.
- Host hooks are removed before host files, and a host whose hooks cannot be detached keeps its files, rules
  ownership, record entry and shared image, because a broken `settings.json` had left hooks pointing at removed files.
- Edited image files stay and are named by uninstall and purge unless their content proves they are package files,
  because recorded paths alone had authorized deletion. Links are never crossed or removed; unreadable entries are
  kept, and a link, inspection error or removal failure exits 1 instead of claiming complete removal.
- Purge re-checks the home after removal, names files that appeared with `Appeared during purge:` and exits 1,
  because a run started during purge can recreate a file after it was removed.
- Repeating `uninstall` for a home with no recorded owners asks whether anyone still uses it, because declining
  removal once had left a home that the next uninstall incorrectly called "not installed".
- A migrated old record is no longer treated as every unrecorded host's own installation, because update and
  uninstall had operated on another host's files. Install or update can record an unrecorded host from its
  package marks.
- Install and update refresh the host's stale image verification even when its files are current, because the
  "up to date" exit had left the `doctor` warning in place after the prescribed update.
- Command usage refusals point to the command's `-h`, including inside the JSON error from `prune --json`,
  because malformed arguments had failed without showing where to find the correct syntax.
- `model speed` refuses dash arguments before reading config or fetching the catalogue and points to
  `model speed -h`, because `model speed build --fast` had treated the flag as a tier identifier.
- Advisor prose containing clock times, ratios or host:port no longer fails as a file citation, because `00:05`
  had been read as a file and line number. Invented paths and citations outside the allowed files still fail.
- Advisor recommendations can contain full text and paragraphs, because hidden length and line-break limits had
  cut answers mid-citation or caused broken text during decoding. Remaining array bounds are stated in the prompt.
- Broken advisor text now fails with a named contract error, and reply previews preserve whole characters,
  because a NUL-containing answer had passed and UTF-16 shortening could split an emoji.
- An advisor `scope` with `--continue` is refused before starting and asks for a new order id, because continuing
  scope spent the order's only continuation and made its advise phase unreachable.
- Scope checks, snapshots and verdicts read Git file names byte-exact, so Cyrillic and other non-ASCII names work,
  because Git's quoted output had refused valid scopes and judged in-scope edits outside them. Invalid UTF-8 names
  fail instead of being silently replaced, and scope patterns with line breaks are refused before starting.
- An untracked file edit that keeps the same size now appears in the snapshot comparison, because recording size
  alone had made such edits invisible; files that disappear or cannot be read are recorded as missing or unreadable.
- An unreadable `config.json` fails with its path and reason in the runner and `doctor`, because permission errors
  or a directory in its place had silently selected default models and budgets. Only a missing file uses defaults.
- `prune` checks links from the trusted root down and keeps the target on any inspection error, because checking
  from the leaf up had crossed links first and treated unreadable ancestors as permission to delete.

After `npm i -g @lyupro/codex-bridge@0.6.9`, run `codex-bridge update` once to migrate the installation record.
An interactive update asks once whether this host is the home's only owner; answer it, because it decides whether a
later uninstall may remove the shared image. Every host sharing the home should run 0.6.9: older CLI copies do not take
the lifecycle lock. `codex-bridge doctor` from 0.6.8 cannot read a record written by 0.6.9 and reports
`[fail] installation: broken record`; installing 0.6.9 clears that report.

## [0.6.8] - 2026-09-25

### Added

- Every session records the version of the host that runs its hooks, read from the `version` the
  host writes into its own transcript, in `state/host-observations.json`. `doctor` prints a
  `sessionHost` line and one `otherHost:<version>` line for each other host seen in the last 30
  days. Sessions ran in the VS Code extension 2.1.282 while `claude` on PATH was 2.1.281, and the
  extension's `CLAUDE_CODE_EXECPATH` and `CLAUDE_AGENT_SDK_VERSION` are inherited by every `claude`
  it starts, so neither PATH nor the environment names the host.
- A subagent stop that carries an `agent_id` but no `agent_type` records a witness alarm and tells
  the session that the dispatcher gate cannot recognise dispatchers. That was the one host change the
  gate would otherwise have passed silently.

### Changed

- `.host-contract.json` and `state/dispatcher-contract.json` keep one verdict per host version, so a
  CLI session and an extension session on different versions no longer overwrite each other's
  measurement. Existing single-version files are read as the record of their own version.
- `doctor --probe-contract` measures the executable of the newest observed host. `claude` on PATH
  and `CLAUDE_CODE_EXECPATH` are used only when their own `--version` matches it;
  `--probe-executable <path>` names one explicitly. A host that completes the probe but writes
  another version into its transcript records nothing.

### Fixed

- `doctor` and `install` judge the hosts sessions actually ran on instead of `claude` on PATH. A
  machine whose sessions run in an editor extension had its contracts reported as verified for a
  different program, and a permanent `handbackWitness` warning asked for a dispatcher run that could
  never clear it. With no session observed yet, `doctor` says so rather than falling back to PATH.
- The handback witness records the host version from the transcript and compares it exactly. It had
  matched an SDK version to a CLI version by patch number, which accepted unrelated versions sharing
  a patch. An older SDK-based witness file reads as "not seen yet" and keeps its alarms.
- `uninstall` names the host observations among the files it leaves in the package home.

After installing 0.6.8, run `codex-bridge update` once so the home receives the observation code,
then run any shell command in a session. If `doctor` reports the session host as probed on another
version, run `codex-bridge doctor --probe-contract` once (about two minutes of Claude quota).

## [0.6.7] - 2026-09-25

### Added

- The dispatcher gate allows only the single `codex-bridge run …` command derived from its order, and
  hands back the runner's own words. After a handback is delivered, the dispatcher cannot keep
  working; its stop is audited for calls the gate missed, teammate launches are refused, and the
  reply guard looks up runs for that order. A dispatcher had written code itself and returned its
  own `OK`, while another writer started in the same tree.
- `doctor --probe-contract` measures the four host behaviours the dispatcher gate relies on in one
  host run. `doctor` prints four `dispatcherContract:` lines and a handback witness line, so a
  changed or missing host contract is visible instead of silently weakening the gate.

### Changed

- Package state and hook diagnostics now live under `~/.lyupro/.codex-bridge/state/` instead of
  `~/.claude/logs/`; `update` removes the three legacy files so one package no longer splits its
  state across another product's logs directory.

### Fixed

- `codex-bridge hook` and `codex-bridge run` now launch the installed home copy. The installer uses
  the short hook command only when PATH proves it serves that home, `update` rewrites registrations
  in an unsafe form, and `doctor` fails them. Launcher failures exit 1, not 2: a global older
  command once rejected newly registered guard names and refused every shell call on the machine.
- Windows child processes no longer open console windows during delegated runs; visible windows had
  flashed for each process used to snapshot or inspect the repository and host.
- Advisor evidence now names locations as a list, and only an `OK` judged `advise` pass authorizes
  a build. Real citations had failed because multiple addresses were folded into one string, while
  a scope pass or an advice the judge had failed still counted as the second opinion a build needs.
- The published `bin` entries use the spelling npm publishes. Publishing 0.6.6 logged both CLI entries
  as invalid and removed; the registry kept them, but a release log saying so had to be checked by
  hand every time.
- `uninstall` now names every kind of file it leaves in the package home, including runtime state,
  host refusal measurements and conventions; complete removal still requires deleting those files
  by hand.

After installing 0.6.7, run `codex-bridge update` once to rewrite hook registrations to the safe form
and register the dispatcher gate; releases up to 0.6.6 cannot launch the new guard names.

## [0.6.6] - 2026-09-23

### Fixed

- The advise phase is handed the risks it is judged on. `--continue` only grants permission to
  continue: Codex starts a fresh session, and the advise prompt never listed the `predicted_risks` or
  `missing_paths` of the scope run — it even forbade reading those paths — while the judge read them
  from the scope run folder on its own. Every advise run therefore failed with
  `risk_outcomes … count 0`. The launcher now takes one snapshot of the scope result into the advise
  run's `advisor-task.json` (field `scope`) before the run folder exists; the prompt's
  "Scope phase results" section is rendered from that snapshot and the judge reads only it. A scope
  result that cannot be carried is refused before the run starts, spending no quota.
- Repeating a `--continue` call returns the verdict of the run it started. The launcher starts a run
  and returns, and only a repeated identical call attaches and returns the verdict — but a
  continuation refused to attach, and the repeat was then rejected as reusing a spent grant. No
  continuation of any agent could bring its verdict back to chat: a dispatcher reported `FAIL` while
  its run was still working. A `--continue` call now first attaches to the run of the same order id
  whose `continued_from` names the grant; with no such run a new pass starts as before. The grant stays
  single-use.

## [0.6.5] - 2026-09-23

### Added

- A fourth dispatcher, `codex-advisor`, answers "which option is right" before any code is written.
  The other three answer what is: what the code contains, make the change, what is wrong with a
  finished diff. An orchestrator asked for advice four times in a row only after the fact, each time
  convinced its own design was sound — so the advisor is read-only, runs on the Codex subscription,
  and its answer is judged by the package rather than trusted. It works in two phases of one order:
  `scope` (5 minutes) says whether the listed files are enough and names the missing ones, and
  `advise` (15 minutes) continues that run with `--continue` and picks one option. An insufficient
  scope is an `OK` run with `sufficient: false` and the missing paths in `meta.json`, never `LIMIT`:
  `LIMIT` means the quota is gone and calls for the opposite reaction.
- Agreement is made structurally hard to express. The task lists options as `- id: description`
  with no preference marker — a task that says which option the orchestrator leans towards is refused
  before the run starts, because an advisor that knows the expected answer agrees with it. The answer
  names exactly one option id (or `none-of-these` with an unlisted option, and then every listed
  option is rejected with its cost), a non-empty `rejected` list with costs, the strongest
  counterargument, assumptions rated `VERIFIED | REASONABLE | FRAGILE`, a pre-mortem whose early
  checks are a test, a command or an inspectable address, and what the advisor checked on its own.
- Every `path:line` in the advice is checked: it must exist in the worktree, fall within the file,
  and lie inside the listed paths or the paths phase 1 declared missing. The sandbox cannot restrict
  what Codex reads, so the boundary is held on the output — an invented or out-of-scope citation fails
  the run.
- A run phase is a runner concept, not an advisor detail. `--phase` is checked against the phases the
  role declares, travels through `worker.json`, `status.json` and `meta.json`, and the budget resolves
  by role and phase in one place. `budgets.<role>` in the config accepts a number for single-phase
  roles and a phase map (`{"scope": 5, "advise": 15}`, partial maps allowed) for roles with phases; a
  bare number for a role with phases is refused on reading the config instead of silently erasing
  its phases. Existing configs stay valid without edits.
- Every `codex-build` task file carries exactly one `advice:` line: the folder of the advisor run
  behind the order, or one of `mechanical | revert | docs-only | test-only` for work that needs no
  second opinion. Anything else is refused before the run starts, and the value lands in `meta.json`,
  so skipped advice is measurable instead of remembered.

### Fixed

- A scope pattern inside a service directory is refused before the run starts. The verdict fails
  every change under `.git/`, `.claude/`, `.codex/`, `.omx/`, `.omc/` and `node_modules/` whatever the
  scope says, but the preflight check let such a pattern through: an order scoped to
  `.claude/context/architecture.md` worked 22 minutes, wrote every file correctly and was failed for
  one of them. The check now uses the verdict's own definition of a service directory, so the gate and
  the judge cannot become two measures of one tree. A glob that can also match ordinary files
  (`**/*.md`) is still accepted.

## [0.6.4] - 2026-09-21

### Fixed

- A refusal that spends no quota no longer leaves a run folder behind. A second writing run against a
  busy tree was refused correctly, but its folder was created first — and in a repository that hosts
  the run folders, the live writer's witness then spent every tool call ordering the orchestrator to
  revert a directory the tool itself had made, or to stop an honest run. Neither is a safe action. The
  misplaced check was the symptom: refusals sat on two sides of the registration boundary with no rule
  about which side was which, and two gates of the same class already disagreed — a dead sandbox
  refused without a folder, a busy tree with one. The quota-free host checks now live in a module that
  is handed no run directory, so a check added there cannot register a run, and a table test holds
  every refusal with its side and the reason for that side. A busy tree and an unavailable Codex CLI
  therefore write nothing at all: they no longer produce an `aborted_pre_start` folder, and their
  exit code stays 1, because the order was correct and the host or the tree was not.
- The live witness and the final verdict judge one worktree by one definition. The witness read
  `git status --porcelain` on its own while the verdict reads the recorded snapshot, so three kinds of
  change were visible to one and invisible to the other: the run's own folder, the orchestrator's
  environment writes, and gitignored working notes. The witness now composes the same chain as the
  verdict, and its message says first that those three are already excluded — so what it lists is the
  orchestrator's own edit — and only then offers the two actions. A structural test fails any hook that
  spells a worktree query in an argument list; this drift went unnoticed for months and surfaced only
  as a false accusation against a run that was doing its job.
- A file moved inside its own scope is no longer a stray. The shared snapshot was read with git's
  rename detection on, which prints one row spelled `old => new` — not a path, and matching no scope
  pattern. The witness named that token at the orchestrator, and the verdict would have failed an
  honest build for a `git mv` it was told to make. The snapshot is now read with `--no-renames`: a
  rename is a deletion plus an addition, two real paths, each judged on its own merits.
- A scope pattern that can only name a directory is refused before the run starts. A scope is compared
  against file paths, never directories, so `muse/scripts` authorises one file that will never exist
  while everything created inside the folder counts as a stray. Declared patterns escaped this by luck
  — `git ls-files` prints no directories — but `--scope-new` is exempt from the existence check by
  design, and a run ordered with `--scope-new muse/scripts` worked ten minutes, returned a filled
  result, and was failed for the three files it created there. A trailing slash, a name that is a
  directory on disk, and a glob-free name whose last segment has no extension are now refused before
  the run folder exists, with the spelling that works named in the refusal. Patterns containing a glob
  are never judged by these rules.

## [0.6.3] - 2026-09-17

### Added

- A dead Codex sandbox refuses the run before it spends quota. On 2026-09-16 an unclean Windows
  shutdown left the sandbox helper's state file as 22 zero bytes, and every delegated run after it
  paid for a session in which not one command ran — one scout even came back `OK`. The launcher now
  asks the sandbox to echo a marker before the run folder exists, and calls it dead only on double
  evidence: the role's own flags and a flagless control both produce no marker, neither reports an
  argument error, and the CLI still answers `--version`. Codex had already changed the shape of its
  own sandbox command once, so anything the probe cannot judge lets the run start and is named in
  the reply — a release that stops accepting the package's sandbox flags cannot turn the check off
  silently. `stderr` is quoted for the operator and never parsed. The probe is bounded on every
  path: a hung attempt stops the whole Codex tree rather than the `cmd.exe` in front of it, and a
  capture that overflows is inconclusive, never dead. Windows and Linux are judged, each after both
  outcomes were seen live on it; on Linux, where a dead sandbox is the ordinary state of a fresh
  Ubuntu 23.10+ server, the refusal names the AppArmor profile that repairs it and warns against
  lifting the restriction through `sysctl`. macOS is skipped — no outcome has been observed there.

### Fixed

- A scout that executed no command can no longer come back `OK`. On the dead sandbox of 2026-09-16
  a scout was graded `OK` without reading a single file: its evidence explained that the files were
  unreadable, and the coverage gate only checked that the evidence was a non-empty string. The
  verdict now requires a fact before it judges coverage — at least one completed
  `command_execution` in `events.jsonl`, with any status or exit code. Refused calls never enter the
  stream, which is what makes the fact reliable; across 99 earlier successful scout runs it was
  missing exactly twice, both on that sandbox.
- Quoted text no longer reads as shell commands to the worktree lock. The write-intent scanner read
  quotes three different ways, and its raw split on `;` and `|` cut inside them: an `awk` script
  containing "Do not touch any file outside" was refused on 2026-09-16 as a write to `any`, `file`
  and `outside` — the fourth refusal on one root after `node -e`, `sed` and a heredoc body. One
  lexer now owns quotes, escapes and command boundaries for all three consumers, drops comments, and
  opens subshells and `$(…)` only where the shell does.
- An argument that happens to be a command name is not a write. `git log --grep rm -- README.md` and
  `grep -rn touch src/` were refused while a build held the repository, because the scanner looked
  for `rm` and `touch` in any word. A command name now counts only in command position — after
  assignments, reserved words, leading redirections, a short list of launchers, and a `find -exec`
  action up to its terminator.
- A stop at the deadline cannot block the launcher forever. `stopCodex()` gave `taskkill` no timeout,
  so a stalled `taskkill` held the event loop and every settlement timer with it. It now has ten
  seconds, after which the direct child is killed.
- The response guard judges a run by its own process, not by a bare pid. Without the run folder or
  the recorded start time, a pid reused by another process after a reboot read as "the run is still
  working", and the guard held the dispatcher on a dead run until the session's retry budget stopped
  the session.
- The project list no longer prints the raw `running` of a run whose worker died before writing
  `meta.json`. A row without a verdict shows what closing the run would write: `abandoned` for a
  dead or foreign process, `unverified` when the end cannot be proven. The "live now" column keeps
  its fresh-heartbeat policy.

### Changed

- One module decides whether a recorded run is still live. Seven places answered that question on
  their own through pid-first wrappers whose other inputs were optional — which is how the response
  guard came to ask with a bare pid and the project list never to ask at all, although
  `markAbandoned()` already held the exact rule. `src/home/lib/meta/run-liveness.mjs` now owns it,
  and `tests/one-liveness-judge.test.mjs` fails the suite when another module asks a process
  identity, re-exports one under a new name, or declares a pid-first wrapper again.
- The rows a reply carries are rendered by one function. The Retention row had been copied into five
  reply functions and was still missing from the runner's failure path, so a runner failure lost it;
  a sixth copy for the sandbox row would have repeated that defect.

## [0.6.2] - 2026-09-07

### Fixed

- No command greets the operator with a deprecation warning of its own. On Node 24 every `install`,
  `update` and `doctor` printed `[DEP0190] DeprecationWarning: Passing args to a child process with
  shell option true` ahead of its useful output, because the check that asks the command on PATH
  for its version ran through a shell — the only way to execute the `.cmd` shim npm writes on
  Windows. The shim is now located on PATH and executed directly, and the interpreter comes from
  `ComSpec` instead of the PATH handed in, so a trimmed PATH cannot turn the check into a silent
  "no version".

### Changed

- A guard fails the suite if a child process in `src` or `cli` is started through a shell again:
  the `shell` option may only be the literal `false`, and `exec`/`execSync` may not be imported at
  all. What this release fixes was not spelled `shell: true` but `shell: process.platform ===
  'win32'`, so a guard bound to the literal would have missed the line it exists for.
- The hook-registration test that claimed to cover a command of another version handed a directory
  holding no `codex-bridge` and exercised the unreachable branch instead. It now runs a fixture
  shim in a directory named with a space, brackets and an ampersand, covering both branches and,
  for the first time, that a version is read at all.

## [0.6.1] - 2026-09-07

### Fixed

- `update` names the package it acted from. Standing in a clone while an older copy answers from
  PATH, the command compared the home against its own files and said `codex-bridge is up to date` —
  true about the package that ran, silent about the one on screen, and the cause had to be found by
  hand. Every outcome now carries the name, version and path of the copy that answered, and when
  that copy is not the checkout the operator is standing in, a second line names both versions and
  the command that changes which one answers.
- `permissions add` reports the state of the rule set instead of the size of its own change. A
  complete set answered `Added 0 permission rule strings.`, where zero reads as a refusal rather
  than as "all of them are already there".

## [0.6.0] - 2026-09-07

### Added

- `codex-bridge model` answers which model and reasoning depth each of the three roles runs on, and
  where each value comes from — the operator's config file or the package default. The config is one
  file per machine, shared by every project on it, and the command says so: changing a model here
  changes the executor for every repository this host delegates from.
- `codex-bridge model list` prints the live catalogue, hidden models included and marked as hidden.
  A model Codex does not advertise is still a model the operator may choose; omitting it would mean
  deciding for them and then explaining why the system has a model the list denies.
- `codex-bridge model set <role> <model> [effort]` and `model unset <role>` write that choice. The
  pair is checked against the catalogue entry of that very model at the moment of writing, so
  `ultra` — supported by the newest model and rejected by the package's own flat list until now —
  became reachable, and a depth the chosen model does not offer is refused with its supported
  depths named. Nothing is substituted silently: the command never changes what it was not asked to.
- `codex-bridge model speed <role> <tier>` pins a paid acceleration tier, and `model speed <role>
  unset` removes it. The tier is spelled with the identifier the catalogue reports for that model,
  never a word held in the package, and the command writes nothing until a second call ends in
  `confirm` — the first prints the catalogue's own description of the tier and a link to the page
  carrying the credit multipliers. The installer now also places one `ask` rule of its own, so the
  host asks the operator before an agent can run that command at all.
- A pinned tier reaches the run: the launcher passes `-c service_tier=<id>` when, and only when, a
  role has one pinned.

### Changed

- The depth of a run is no longer validated against a list held in the package. That list had
  drifted from the server in both directions — it offered a depth no model accepts and refused one
  the newest model supports — so the writing command asks the catalogue and the hot path checks only
  the shape of the value. The arbiter at run time is Codex itself, whose refusal is more accurate
  than a copy of its data.
- One boundary now owns every write to the run config, and it persists only the edit it was given.
  Reading merges the package defaults, and the previous writer saved that merged object, so a single
  edit would have frozen every default into the operator's file — worst of all the list of
  environment paths, which the package extends as it learns of new ones and which decides whether a
  change belongs to the run or to the environment.
- The word `mode` no longer names three different things in this package. The reviewer's flag is
  `--changeset`, the prune says which strategy, the table which truncation, and one registry answers
  who the three agents are.
- The README states the suite size it actually has.

### Fixed

- Two edits of the config racing each other can no longer lose one of them. Both commands read the
  role profiles, waited seconds for the catalogue, then wrote what they had read, and three
  concurrent processes all reported success while one edit was missing from the file. The edit
  boundary now reads the file itself, hands the fresh value to the caller's transformer, compares
  the bytes immediately before publishing, and holds the lock this package already used for the
  rules-ownership registry — one definition now serves both writers.
- The worktree lock reads the shell rather than the prose someone wrote into a document. A plain
  `cat > file << EOF` handed the whole command, heredoc body included, to the analysis, so the word
  `touch` inside an English sentence made the next words look like files being written. The reverse
  hole closed with it: the tail after a heredoc's closing marker was not parsed at all.
- A dead run stays dead even when Windows hands its process id to someone else.
- The reader of the Codex user configuration answers about configuration, not about prose inside it.
  A multi-line TOML literal could contain a line indistinguishable from an assignment, and it was
  read as the setting; an empty argument threw past the module's own error boundary, which exists so
  the table renders whatever state the file is in.

## [0.5.5] - 2026-08-28

### Fixed

- The write guard now reads quoting, so a redirect character inside a quoted argument is text rather
  than an operator. While a delegated run held the repository, `sed -E 's#(A ).*#<redacted>#'` was
  refused as a write to a file named `#'`: the scan ran over raw text, so the `>` looked like a
  redirect and the token after it looked like its destination. The file already carried a defence
  against this class, added after a `node -e` expression was misread the same way, but that defence
  filtered candidates holding characters no file name may contain and the one refused here held
  none. The guard still fails closed: when quotes cannot be balanced the scan behaves exactly as
  before, because answering "no write here" to a line it cannot parse would be worse than the false
  refusal being removed.
- The installation summary no longer reads as a bug. Four `PreToolUse` guards printed as
  `PreToolUse and PreToolUse and PreToolUse and PreToolUse` because the sentence joined every hook's
  event; it now groups by event and counts.
- The installed-file count agrees with `doctor`. The summary counted the Codex rules file among the
  files while `doctor` reports it on its own line, so `68` sat next to `67` and read as a lost file.
- `Granted 0 permission rule(s)` no longer reports the good outcome as if it were a failure. When
  the set is complete the summary says so; on a host whose settings were edited by hand it says how
  many rules are missing and how to restore them, instead of claiming all are in place while the
  operator gets permission windows. The already-installed branch reports the set by reading it —
  granting there would have restored a deleted rule under the heading "nothing to do".
- A contract probe that refuses to judge now carries the host's own words. `The host exited with
  status 1.` was the entire account of a failure on a live host; the last non-empty line the host
  printed is now part of the reason. What counts as honoured, ignored or inconclusive is unchanged.

## [0.5.4] - 2026-08-28

### Added

- A gate that holds every registered hook to one rule: a hook may not add anything to what the host
  runs. A neighbouring package spent a whole plan undoing the opposite habit — its `PreToolUse` hook
  wrapped the agent's command in a pipe, and because a host permission rule is matched against the
  beginning of the final string and is not applied at all once that string carries a substitution or
  a compound operator, every command it touched became unresolvable by the operator's own rules.
  This package reported those windows on 2026-08-15 while carrying none of the cause. The gate reads
  both behaviour and sources: a hook may return only the keys that refuse or speak
  (`permissionDecision` of `deny` or `ask`, `permissionDecisionReason`, `additionalContext`), and no
  hook source may mention a key that replaces what the host is about to run. `permissionDecision:
  "allow"` is refused as well — the host stopped honouring it between 2.1.119 and 2.1.231, and while
  it worked it was a blanket auto-approve over the operator's own deny rules.

- `doctor` and `install` now say whether this host still honours a hook refusal. Every guard in this
  package refuses work with `permissionDecision: "deny"`, and the sibling key of that same object
  died quietly — a neighbouring package established that `"allow"` stopped being honoured somewhere
  between host 2.1.119 and 2.1.231, with no error printed on the way. Nothing here would have
  noticed `deny` going the same way, because the suite checks that a hook RETURNED a refusal, never
  that the host APPLIED it. The record is bound to a host version, since that is what changes
  underneath an installation, and reports five states: never probed, probed on another version,
  refusals ignored (which names the guards it makes inert and exits non-zero), verified, and a host
  whose version cannot be read.

- `codex-bridge doctor --probe-contract` performs that measurement on a live host, and every message
  that a probe could change now names it. The probe builds a throwaway rig outside the repository,
  registers one temporary hook there that refuses one marker command, runs the real host inside it
  and judges by whether the marker file appeared. Three conditions were bought by a measurement that
  first reported a working host as dead: only the tool under test is allowed (`--allowedTools Bash`),
  because the nested session otherwise sidesteps the refusal with `Write` and writes its own report
  of being blocked into the marker file; the verdict comes from what executed, never from what the
  model said about it; and settings are read from the project alone, or the operator's own hooks get
  measured instead. A crash, a timeout or a hook that never fired records nothing and exits 2 — an
  absent marker is only evidence when the host survived to the end, and a probe that announced a
  contract as verified without measuring it would be the very silence this record exists to break.

### Fixed

- A run now reads the operator's configuration instead of the copy shipped inside the package. The
  installer seeds `config.json` into `~/.lyupro/.codex-bridge/`, the CLI read it from there, and the
  runner built its own path from the module it happened to live in — so `codex-bridge run` opened the
  package's seed, in which no profile is ever configured. A model and a reasoning depth pinned by the
  operator on 5 August reached no run at all: every run silently used defaults, `env.json` recorded
  `"models": {}`, `meta.json` recorded no model because no `-m` was ever passed, and `doctor` kept
  confirming the setting because it resolved the path correctly. Three releases shipped that way, and
  it surfaced only when a service refused a reasoning level and the command line in the run folder
  turned out to name no model. Installed from npm, the file the runner read also sat inside
  `node_modules` and was replaced by every update, contradicting the documented promise that
  configured profiles survive one. There is now one resolver of the host home for both halves of the
  repository, the printed state names the file together with where that path came from, and an
  end-to-end test fails if a configured profile stops reaching the assembled Codex command line — the
  existing unit tests injected the profile as an argument and could not see the file at all.

- Every reply now names the worker that ran it: `Model: <model> at <depth> effort (<where the depth
  came from>)`, beside the log link. `worker.json` and `meta.json` carry the same profile, including
  whether the model came from the configuration or was left to Codex, and whether the depth came
  from the request, the configuration or the fallback. A dispatcher reads these rows and nothing
  else, and for three releases none of them named a model at all — which is why a run on a model
  nobody ordered could go unnoticed. A depth silently served by the fallback is the same silence one
  level down, so it is reported the same way. Runs recorded before the field simply keep their old
  replies.

- `minimal` is no longer accepted as a reasoning effort. It passed validation and was then rejected
  by the model itself (`Unsupported value: 'minimal' is not supported with the … model`), so an order
  died four seconds after launch on quota already spent. The allowed set is now exactly what the
  service enumerates: `none`, `low`, `medium`, `high`, `xhigh`, `max`. A validator that admits a
  known-dead value is worse than no validator: it moves the refusal past the point where refusing is
  free.

## [0.5.3] - 2026-08-23

### Fixed

- The worktree lock knew writing by tool name, and a shell writes anyway. It denies edits inside a
  repository held by a live `codex-build` run, but was registered only for
  `Write|Edit|MultiEdit|NotebookEdit`; on 2026-08-16 a `python - <<PY` heredoc inside `Bash` walked
  past it and appended to `CHANGELOG.md`, and the run reported `FAIL — out-of-scope changes (1)`
  for work it had finished correctly. Two guards now cover the gap from both sides. The lock's
  matcher takes in shell tools as well, and `shell-write-intent.mjs` refuses the obvious forms —
  redirection, `tee`, `sed -i`, `cp`, `mv`, `rm`, `touch`, `truncate`, a heredoc fed to an
  interpreter — before they run. Behind it, `worktree-witness.mjs` compares the tree after every
  shell command against the run's recorded snapshot, drops everything inside the run's declared
  scope, and names whatever is left: a run may only write inside its scope, so the rest is another
  hand. The recogniser states in its own header that its list is not complete and cannot become one
  — that is precisely why the witness stands behind it.

- The recogniser knew `sed` and did not know `sed.exe`. Its interpreter pattern had always allowed
  the suffix — `python.exe` opens a heredoc like `python` does — but the command list compared bare
  basenames, so the spelling this platform hands over walked past the guard while the identical
  command without the suffix was refused. Found accepting a delegated run of 2026-08-17 that had
  recorded the gap as intended behaviour: a test asserting `sed.exe -i` is not a write. A test that
  states a defect is true keeps it, so the recogniser now strips the suffix and the case asserts the
  refusal.

- Delegated read-only runs could not execute a single command. codex-cli 0.149.0 on Windows builds
  its sandbox from `windows.sandbox` — `elevated` or `unelevated` — and the unelevated token refuses
  CreateProcess outright: every command a run tried came back as
  `Rejected("… rejected: blocked by policy")` before the process existed. The setting lives in the
  operator's `config.toml`, which `--ignore-user-config` drops on purpose, so on 2026-08-23 every
  `codex-scout` and `codex-review` run reported honestly that it could not read anything and was
  then failed by its own quality gate for having no code references. `codex-build` kept working, and
  that looked like "read-only is broken" — but it is the one agent that does not pass
  `--ignore-user-config`, so it inherited the key from a line in a personal file the package does
  not own; with that flag its `workspace-write` runs are refused just as flatly. Four probes on the
  installed CLI, differing by this flag alone, separate the two. All three agents now pass
  `-c windows.sandbox=elevated` on Windows, so isolation from the operator's config stays intact and
  the sandbox each agent is entitled to is the one it actually gets. The value carries no quotes
  because the command line goes through cmd.exe, where a double quote is refused before launch.

- A hook fix could not reach a host that already had the hook. Installation identifies our entry by
  its command and ignores which matcher group it sits under — deliberately, because the matcher
  grows whenever a host spelling is added and a lookup by matcher would register a duplicate and
  orphan the old entry at uninstall — but nothing afterwards moved the entry to the matcher the
  package declares now. A host installed before 2026-08-17 kept `Write|Edit|MultiEdit|NotebookEdit`
  for the worktree lock while the package had been saying `…|Bash|PowerShell` for days:
  `update --force` reported success and rewrote nothing, so the guard never saw a shell command and
  two honest delegated runs were failed for a file written through their window. Merge now moves the
  entry under the declared matcher, drops the group it emptied, leaves a group holding someone
  else's hooks exactly as it was, and still cannot produce a second registration of our command for
  one event.

- `doctor` stated the matcher this package expects as though it had read it. Its hook line was built
  from the registry, so a host still registered under an older matcher was reported as healthy with
  the new matcher's text — on 2026-08-17 it printed `…|Bash|PowerShell` over a `settings.json` that
  said `Write|Edit|MultiEdit|NotebookEdit`, and the operator had no way to see that the worktree
  lock could not see a shell command at all. Same shape as the 2026-08-10 defect in this file:
  a check that compares the package with itself cannot fail. The line now prints the matcher the
  host recorded, and a difference from the declared one is a `warn` naming both values and
  `codex-bridge update --force`.

- The worktree lock refused four kinds of work it cannot protect. A miss by this guard is
  survivable — the witness names the fact afterwards — but a false refusal has no backstop and
  simply stops the orchestrator. An ignored path was refused, which made the plans and checklists a
  live run is documented in unwritable, although a run is only ever failed for what
  `git status` reports; an unexpanded shell variable was resolved against the working directory and
  refused as a path inside the repository; a backtick in the TEXT of a heredoc was refused as a
  path; and a comparison operator in code (`node -e "i>0?'yes':'no'"`) was read as a redirection.
  The lock now passes a path git proves is ignored — and only that, so a missing repository or a
  missing git keeps the refusal, while `.git` stays refused whatever git answers — a redirect
  target wins over document text (the 2026-08-16 python heredoc is still refused), and a candidate
  opening with `$`, `%` or a backtick, or holding a character no file name may contain, is not
  reported as a target.

- Every number this package advertises about itself was wrong. The npm description said "5 guards,
  604 tests" — a count three releases old, next to a registry that had grown a sixth hook the same
  week — README said 705 while the suite ran 757, and CLAUDE.md said five guard hooks. Each was
  caught by eye during a release, which is how the one in `package.json` survived three of them: a
  number written in prose has no reader that can fail. The whole-suite run now compares the size
  README claims against what the run reported and exits non-zero naming both, and a test holds the
  guard count in README, CLAUDE.md and the package description against `HOOK_DEFINITIONS`. Deleting
  the sentence fails the same way an outdated one does; a single-file run reports nothing to
  compare and stays silent.

## [0.5.2] - 2026-08-16

### Fixed

- The guard punished the very refusal the package demands. A dispatcher whose command the host
  denies is told by its own prompt to answer `FAIL`, name its order id and name `codex-bridge
  install`; the guard knew only `RUN=` and `ATTACH=`, so that honest answer read as "no run
  exists" and was blocked three times before the exhausted try budget let it through. A probe on
  2026-08-16 with `Bash(codex-bridge:*)` denied spent 31.5k tokens on an answer worth ten, and the
  counter recorded `{"state": 3}` against it. A host refusal is now a recognised shape beside the
  two run lines: a reply that declares failure, names its order id and names the remedy passes on
  the first try, before any check that looks for a folder on disk. A reply that declares failure and
  names the remedy but omits the order id is blocked with that exact part named — the prompt asked
  for it in prose, and prose is a request a model can silently skip.

- No Claude Code host had registered the three dispatchers since 2026-08-10. The stop-guidance
  sentence added that day — `` before `TaskStop`: TaskStop removes the wrapper … `` — was
  substituted into the `description:` line of each agent's frontmatter, and an unquoted YAML scalar
  cannot contain a colon followed by a space: the frontmatter did not parse, so the agents did not
  exist as far as the host was concerned. `doctor` reported every file present the whole time,
  because it counted files instead of reading them. Installation now re-emits frontmatter as valid
  YAML — any value a reader would not take as a plain scalar is quoted, the sentence survives
  verbatim — `doctor` parses each installed definition and checks its `name`, and the suite parses
  everything the installer would write.

- A run ordered under another run's order id is no longer answered with that run's verdict. On
  2026-08-15 a build ordered as `plan42-run3` carried the id of `plan42-run2`, and the runner
  printed run2's `OK`, run2's file list and run2's suite over a worktree where nothing had been
  done — only a manual `git status` stopped a commit of work that did not exist. An order id names
  one task: when the id already belongs to a run whose task text differs, the runner now refuses
  with exit code `2` before printing anything, naming the folder that owns the id and the two
  remedies (a new `--order-id`, or `--continue`). Repeats of the same task, continuations, and runs
  recorded before the `task_hash` field attach exactly as before.
- The same collision is now refused one step earlier and checked one step later. `order-gate` denies
  the dispatcher call itself when the ordered id already belongs to a run with a different task —
  before any quota is spent — and `reply-guard` blocks a reply whose run records a different
  `order_id` than the one the orchestrator ordered, read from the dispatcher's own transcript. Both
  read the single definition of "the same task" the runner uses; a second copy of that rule would
  drift silently, which is the failure this change exists to end. Every uncertain disk state — an
  unreadable task file, a missing runs directory, a run folder written before its `status.json` —
  passes, because a guard nobody can predict is a guard everyone works around.
- Delegating to a dispatcher no longer stops on a permission prompt. The shipped agent definitions
  started a run by absolute path — `node "<installed dir>/run-codex.mjs" --agent … \ …` — and a host
  matches permission rules against the beginning of a command line, so a rule written for this
  package could never match it. The only way to start a run is now the package command,
  `codex-bridge run`, on a single line: no interpreter, no path, no line continuation. The task
  statement travels as `--task-file`, because a heredoc forces the invocation back into the
  multi-line form that no rule can cover; stdin remains supported for the direct call, and giving
  both channels is a refusal rather than a silent precedence.
- Installed hooks could not run at all. The installer reshaped the source tree — hooks to one
  directory, their modules to another — so every hook's relative import was correct in the clone and
  false on the host, and all five guards died on `ERR_MODULE_NOT_FOUND` from the day the package
  moved to its branded folder. The suite stayed green because it exercises the clone, and `doctor`
  called a hook healthy on the strength of a line in `settings.json` without ever starting the file.
  The source now contains a literal image of the installed home, `src/home/`, and installation
  copies it one to one.
- The reply guard no longer sends a refused dispatcher down the one road the host cannot allow.
  Seven of its block texts said "Run run-codex.mjs and return its stdout verbatim" — the sentence
  removed from every prompt in this release, because a command line naming a file can match no
  permission rule. They were the worst place for it to survive: a dispatcher reads them at the one
  moment it is looking for what to do next, having just had its answer rejected. All seven name
  `codex-bridge run`. The invariant behind them was the actual defect and is now stated as a rule
  rather than as a shape: no line of code in a hook may name the runner file, whole-line comments
  excepted. The earlier expression-bound check could not see the text a session is shown when its
  turn is ended, which is where the same sentence would have survived a fourth cleanup.
- `doctor` no longer calls a host healthy when an installed agent definition is not this package's.
  Drift was advisory — a message, exit code 0 — while an unreadable definition was already fatal. A
  checklist run planted the pre-0.5.2 invocation, a file path instead of the package command, in an
  installed agent: `doctor` printed the drift and still exited 0, so a script or a CI step would
  have called that host healthy while every delegation on it stopped at a permission prompt. Any
  definition that differs from the package now exits 1 and names `codex-bridge update --force`.

### Added

- `codex-bridge run` — the public entry point for starting a delegated run, with the same flags,
  stdout and exit codes as the historical file invocation.
- Both lines that identify a run to its caller carry the order they belong to:
  `RUN=<path> order-id=<id>` and `ATTACH=<path> order-id=<id> started=<time>`. A reply naming a run
  cannot be checked against the order that was placed unless the id travels with the folder.
- Two structural guards that make the above regressions loud instead of silent: the install plan
  must stay isomorphic to the shipped home image, and every registered hook must actually start as
  a child process with its imports resolved.
- `doctor` compares the version answering a hook against the installed copy, verifies the installed
  agent definitions against the repository, and downgrades to a warning instead of reporting code it
  never ran as healthy.

## [0.5.1] - 2026-08-12

### Fixed

- Installing or uninstalling no longer fails over a rules-registry lock that is busy for one more
  millisecond. Windows answers a taken lock with three codes, and only one of them is `EEXIST`: a
  lock file whose delete is still pending comes back `EPERM`, and a file another process still
  holds comes back `EBUSY` — the acquisition loop treated both as fatal instead of waiting. All
  three now mean "not yours yet", and the decision lives in one exported check, `isLockTaken()`.

### Changed

- The README's first screen names the problem the package solves, keeps the install command inside
  the first 30 lines, adds a second badge row, and shows `doctor` output from a healthy host in
  place of a screenshot.
- The reference documentation under `docs/` is English-only now (`overview.ru.md` became
  `overview.md`), and the working folders — plans, checklists and audits — left the repository and
  its history: a fresh clone contains the five reference documents and nothing else.

## [0.5.0] - 2026-08-11

### Added

- A fifth host guard now catches `TaskStop` while a live Codex run is still writing to the
  repository, names the run and points to `codex-bridge stop <run>` before allowing a repeated
  request. `doctor` and `projects` also surface active runs, so stopping a dispatcher wrapper is
  no longer mistaken for stopping its detached worker.
- `codex-bridge hook <name>` gives Claude Code a stable way to invoke each installed guard, and
  `meta.json` now records the package version that produced a run. The usage report can therefore
  separate historical runs made outside this runner from runs that should satisfy its sandbox
  contract.

### Changed

- **Breaking:** the installed package layout now uses `agents/codex-bridge/` instead of
  `agents/codex/`, `commands/codex-bridge/` instead of `commands/codex/`, and
  `~/.lyupro/.codex-bridge/lib/` for the runner and guards. Slash commands are now
  `/codex-bridge:usage` and `/codex-bridge:env`, and hooks in `settings.json` use
  `codex-bridge hook <name>` when the matching package version is available. Run
  `codex-bridge update` to migrate an existing installation and retire the old layout.
- Runs started without an explicit `--slug` now derive a readable folder name from the required
  order id instead of grouping unrelated work under the dispatcher name. Existing run folders
  remain discoverable by their order id and task fingerprint.
- The README now leads with the package's guarantees, verification and update guidance, and
  limitations before the command reference, and the repository now publishes a security policy
  and private vulnerability-reporting route.

### Fixed

- Guards invoked through a global-install symlink no longer exit successfully without running;
  the direct-invocation check now compares resolved files, so a silent guard cannot allow every
  operation while `doctor` reports it healthy. Hook registration also chooses the short command
  form only when the command on `PATH` is this package's exact version, rather than merely present.
- Retiring the previous layout no longer removes the shared Claude Code `agents/` and `commands/`
  directories. Seeded operator files are moved only after byte verification, and an interrupted
  migration is retried by the next `update` even when the new files are already current.
- A continuation grant that loses its `--continue` flag is now refused before attachment instead
  of replaying an older run's verdict as though new work ran. Attachment output also states
  explicitly that no new work was started.
- The test suite now isolates both installation roots, preventing tests from writing fixtures or
  seeded configuration into the operator's real `~/.lyupro/.codex-bridge/` directory. Migration
  dry runs also name the hook event and matcher instead of printing `undefined`.

## [0.4.0] - 2026-08-09

### Added

- Scope patterns are checked before Codex starts. A pattern that cannot match anything — an
  absolute or drive-qualified path, backslash separators, a `..` segment, or a spelling no
  repository file answers to — is refused with no run folder and no quota spent, for all three
  dispatchers. The file list comes from `git ls-files --cached --others --exclude-standard`, so
  ignored output does not count as repository content. A file the run is meant to create is
  declared with `--scope-new`, accepted only by `codex-build` and recorded in `worker.json`.
- `codex-bridge permissions` reports, adds, and removes the optional shell permission rules for
  both CLI names and the clone entry point. The exact allow and deny strings merge into
  `settings.json`, preserve foreign rules, and are also removed by `uninstall`; `doctor` reports
  an absent or partial set as an optional warning.

### Changed

- `codex-bridge sweep` is now `codex-bridge unlock`. The default scope is the current repository;
  a bare project name remains addressable, and `--all` is now required for the whole store. The
  report shows age, silence, and `alive` / `dead` / `foreign` / `unverified` identity verdicts;
  confirmed-alive records are refused with `codex-bridge stop <run>` instead of being closed.

### Fixed

- Run records now verify that a pid still belongs to the process that started the run, using the
  process start time and a fresh heartbeat before falling back to an OS probe. A reused or
  unverified pid is never signalled by `stop`; `codex-bridge unlock` remains the non-killing way to
  close a record whose process identity cannot be confirmed.
- JSON files written by PowerShell with a UTF-8 BOM are now read consistently by the CLI and
  installed hooks, and one command run creates at most one settings backup without deleting older
  backups.
- A run a guard refused before Codex ever started no longer costs the next attempt a round trip. Such a folder now closes as `aborted_pre_start` instead of the same `failed` a twenty-minute paid run gets, and the chain gate, the continuation limit and the tree baseline all skip it: the same order id starts as a first run, silently, with no `continue:` grant. Reported from a parallel `codex-build` launch — the second run was correctly refused with "two writing runs in one tree are prohibited", and its one-millisecond folder then made the retry demand a grant for work that never happened. Folders written before this release are recognised by what `meta.json` records — `exit`, `session_id`, `events_bytes`, `stderr_bytes`, `tokens_reported` — rather than by whether `events.jsonl` is still on disk, because retention deletes that file from paid runs too. The folder itself is kept: it is the audit trail of who was refused and why.
- `chainBaseline()` takes the first run of the chain that actually started, so a pre-start folder sorting first no longer leaves the next pass without the `state-before.txt` its work is measured against.
- `uninstall --dry-run` names each hook by its own matcher. Three of the four hooks are PreToolUse,
  and a lookup by event alone reported `Agent|Task` for the worktree lock and the prune guard too —
  in the one line an operator reads to see what a removal is about to touch. The removal itself was
  never affected: hooks are found by command, not by matcher.
- The order gate's refusal now shows the line it found. A caller who wrote
  `scope (you may create/modify ONLY these):` was told scope was missing, re-read their own prompt,
  saw it written there, and had nothing to act on; an autonomous run rewrites the same text forever.
  The refusal names the candidate line under the input it belongs to and says why it was not
  accepted — a qualifier between the label and the colon, a value that is still a placeholder, or no
  separator at all — and stays silent when no candidate exists, because then "the input is missing"
  is the truth. The parser accepts exactly what it accepted before: deriving scope from prose would
  give away the only guarantee that a run cannot touch files nobody listed.

## [0.3.1] - 2026-08-07

### Added

- The CLI answers to `codexb` as well as `codex-bridge`, and README now documents the global install that puts both names on `PATH`. Every spelling that can reach deletion comes from one frozen list, and the prune guard builds its matcher from that list rather than repeating the names — two independent lists drift silently, which is exactly how the installer and test hook lists had already drifted. The full name stays primary: the docs, checklists and three agent prompts are written with it.
- Every run carries the rules it is judged by. A seeded `conventions.md` beside `run-config.json` and an optional `.codex-conventions.md` in the repository being worked on are pasted into `task.md` verbatim, under one `## Conventions` section. Either file missing is not an error, and a blank one produces no section at all — rules handed over as an empty heading read as rules ignored. Until now project rules reached a run only when the orchestrator remembered to write "read CLAUDE.md" into the task, and six acceptance passes in a row caught the same class of violation: the rule existed, applied, and had not travelled. Pasting rather than referencing is the point — "read file X" is hope, and a run is free not to.
- `doctor` opens with the path of the package copy answering, marked `clone` or `installed package`, and reports whether the host conventions file was found, warning when it exists but is empty. A global install puts a second copy of the package beside any clone, and `update` copies host files from whichever copy launched it — so two diagnoses of the same host were previously indistinguishable.

### Fixed

- `codex-bridge projects` printed the `last run` column on two clocks. Folder names are written in local time and `meta.finished_at` is an ISO stamp in UTC, and each reached the column through its own branch, so a run whose folder says `144243` was listed as `12:46` — the operator's own zone offset, indistinguishable from a different run. Which run is newest was never affected, only how it printed.

## [0.3.0] - 2026-08-07

### Added

- `codex-bridge sweep [<project>]` closes running records whose runner pid is dead, across the whole store or one project. It changes state but deletes no run folder or transport, never touches a live pid, and lists every stalled-but-live run with the exact `codex-bridge stop <run>` line that ends it. A dead record can therefore be cleared without paying for another run, while a live worker remains the sole writer until `stop` kills it first.
- Every new run folder carries a `heartbeat` file, and `status.json` carries `stdio_drained`. The heartbeat records movement from Codex output and the still-running child rather than a timer that would keep an orphan alive; `stdio_drained` says whether stdout/stderr closed normally or the bounded drain grace had to end the run.

### Changed

- Hook liveness now requires `state: running`, a live runner pid and a heartbeat no older than five minutes. A stalled run therefore stops holding the worktree lock instead of holding it until the deadline; the refusal that remains — always about a working run — says how long ago it last made progress and prints `codex-bridge stop <run>` for taking the repository back early. Record cleanup and the second-writing-run check still judge by pid alone, so a stale but live run is released to the operator, not closed underneath its worker.
- The worker closes a run after `exit` with a bounded 30-second grace for stdio drain instead of waiting for `close`, which a grandchild can hold open forever. Healthy runs keep the event tail that carries their result and record `stdio_drained: true`; only the fallback records `false`.
- The three dispatcher prompts now open with one shared no-self-execution block rendered through `{{CODEX_NO_SELF_EXECUTION}}`. If `run-codex.mjs` does not start a run, the dispatcher must return `FAIL` and stop, and a reply with no run folder is blocked by the guard. The installed prompts change only when the host runs `codex-bridge update`; a host that does not update keeps the old prompts.

### Fixed

- A dispatcher that cannot start Codex can no longer read the code, write the files or fix the tests itself and claim a result. The guard also rejects a made-up reply with no `RUN=` or `ATTACH=` behind it: no run, no result.

## [0.2.0] - 2026-08-06

### Added

- `codex-bridge projects` gives the run store a way to look at itself: one line per project — runs, weight, tokens spent, how many are running right now, when the last one started — and one line per run under a project name, plus `--json` for scripts. The store had grown to 12 projects, 152 runs and 80 MB with no command that could answer "what has Codex been working on"; the only way in was a file manager. The count of live runs is computed by the same module the reply guard and the worktree lock use, because a second detector of a live run sitting next to the first would drift from it silently.
- `codex-bridge prune` reclaims that space, and it is built to be hard to fire by accident: without `-f` it prints a plan and deletes nothing, `-f` still asks before each step, and with no terminal it refuses outright — deletion is an operator action, and the bypass flag that would undo this is deliberately absent. A gentle prune removes transport only (event streams, stderr, the archived `raw.log` of older runs) and leaves accounting, reports and worktree snapshots in place, so a task can still be continued and still be read after its megabytes are gone; `--purge` is what takes a folder whole, and it is refused together with `--all-projects`, because deleting a dozen projects with one command has no second line of defence. A live run is never a target — it is recognised by its process, not by a status file, since the file that would be deleted is the verdict being written right now.
- Run transport is dropped automatically from runs older than 30 days when a new run starts, and the dispatcher's reply says how much was freed: a rare event that goes unexplained sends someone looking for a fault. Automatic cleanup can only shed weight — the code to remove `meta.json` or a folder does not exist on that path at all, so it cannot be switched on by mistake — and `retention` in `run-config.json` changes the age or turns it off. Both `install` and `doctor` say out loud that it is on, because an installer that quietly starts deleting files is a surprise, not a convenience.
- A fourth hook refuses `codex-bridge prune` in an agent's shell command before the deleting process exists. Mentioning the command is not calling it: heredoc bodies and quoted text are stripped before the check, after the guard rejected the very commit that introduced it over a command name in the message. `git prune` and `npm prune` are left alone — a guard that breaks unrelated work is a guard that gets removed, and then it protects nothing.
- `codex-bridge read <run>` renders a run's events as text on demand. Readability is now something the package produces when asked rather than a file it keeps, and a rendering that is not stored cannot disagree with the facts.

### Changed

- Runs go through `codex exec --json`, and `events.jsonl` is the single source of the quota signal, the token count, the session id and the failure reason. The stream is written by the CLI, not by the model, so a quotation out of a source file can no longer reach it. `tokens` is input plus output with the CLI's whole `usage` object beside it, and `session_id` comes from `thread.started` instead of a line matched in a log.
- The reason for a `FAIL` is taken from the run's own error event rather than from `stderr.log`. A live probe showed `stderr.log` is not empty even for a clean run — 488 bytes of execpolicy refusals, repository paths included — which made the reason a random blocked call instead of the real one. The transport branch keeps the reason the CLI itself gave with its status code: a `LIMIT` whose reason does not mention the quota is the same class of defect.
- A run that never began is one with no events *and* no stderr. Stderr with no events is a CLI that did not understand a flag — a different diagnosis, calling for a different action, and the two no longer collapse into one.
- `log_bytes` in `meta.json` is replaced by `events_bytes` and `stderr_bytes`.

### Removed

- `raw.log` is gone. Under `--json` it would have been a byte-for-byte copy of `events.jsonl` — a second source of truth with no role of its own — and the package already declared it ephemeral and safe to delete while resting the "abandoned at start" verdict on it. An artifact one is allowed to remove cannot be the ground of a verdict.
- The text detector of the quota signal is removed entirely rather than kept as a fallback. While the regular expressions live, so does the class of defect they caused.

### Fixed

- `LIMIT` is set only by an error event from the CLI carrying `status: 429` or an error type naming the limit. A `codex-build` run that had finished its work grepped the package's own test fixtures, printed a line where `ERROR` and `rate limit` stand together, and was closed as quota-exhausted — the work was complete and the suite was green, and the verdict threw it away.
- A run killed by its time budget says so. It records `stopped_on_deadline` and answers `FAIL — run stopped on its deadline`, instead of inventing a reason out of whatever text was nearest.
- A log file that cannot be written no longer leaves Codex orphaned. An unhandled stream error used to kill the worker while the CLI kept burning quota with nothing left to close it; now either stream failing takes down the process tree, so the run dies with its process rather than instead of it.
- A run that exited honestly is no longer marked as killed by its deadline. The timer judged by `close`, which a grandchild process can hold open long after the run is over; it now watches `exit`.
- A verdict is never shortened to fit the terminal. In a narrow window `running` was printed as `…nning`, which reads as a damaged run rather than one still in flight; a verdict is one word from a known set, like a number or a date, and the run name is what a narrow table gives up instead.
- The CLI's own warnings are no longer read as the model's complaint about the order. `codex-cli` announces a deprecated configuration key through the same event shape the model uses for a content error, before the turn even opens — so a failed run on such a host would have answered "`[features].codex_hooks` is deprecated" when asked why it failed. Only events after the first `turn.started` are the model's; a complaint about the order cannot predate the model's first thought.

## [0.1.4] - 2026-08-05

### Added

- A continuation has to prove the orchestrator ordered it. `--continue` is refused unless the task text carries a `continue:` grant naming the run being continued and why, and the refusal costs nothing: no run folder is created and Codex is never started. The grant is single-use by construction rather than by a counter — continuing the last run of a chain appends a later one, so the same line stops matching by itself. Until this release a dispatcher could decide on a second pass alone: one did, spent 75 691 tokens of the Codex subscription and created a module the order never asked for.
- A reply that stays silent about a live `codex-build` run of the same project is blocked. The guard reads the project's runs folder from disk instead of trusting the paths the reply chose to mention, so a second run can no longer be left working in the background while the verdict of the first is handed back. Runs of `codex-scout` and `codex-review` are not counted: they hold a read-only sandbox, and blocking a reply over one would spend the guard's budget on a run that touches nothing.
- A `PreToolUse` lock refuses file edits inside a repository held by a live `codex-build` run. Knowing that a run is live is not the same as being unable to disturb it — edits made during that window land in the runner's before/after snapshot and fail an honest run for work it never did. An edit made through `Bash` still walks past the lock; parsing a command line is not something a guard can do reliably.

### Fixed

- `doctor` names the file each hook was registered for. With two hooks on one event it matched the installation record by event alone and reported the worktree lock's matcher as pointing at `order-gate.mjs` — the one line where an operator can check what is installed, showing the wrong file.
- Hook presence is decided by this package's own command rather than by the matcher it currently sits under. The matcher is generated from the list of host tool names and grows whenever a spelling is added, so a host installed under the previous matcher would collect a duplicate hook on update and keep a hook pointing at a deleted file after uninstall.

## [0.1.3] - 2026-08-05

### Added

- Dispatcher calls are refused before a subagent exists. A `PreToolUse` gate rejects a `codex-*` call whose task text carries no order label — and, for `codex-build`, no scope — or whose value is still a template placeholder. Until this release the missing input was discovered by the runner, after the subagent had been created and paid for out of the Claude subscription.
- `codex-build` declares the outcome of its own run in a required `outcome` field. A run that could not do the work reports `fail`, and the verdict goes red with the reason even when the worktree is clean and verification is green — the shape that used to answer `OK`, because an empty delta is a legitimate outcome the runner cannot tell apart from a failure. Whether a run owed that declaration is read from the response schema it was handed, so runs recorded before this release keep the verdict of their own day.

### Changed

- Every dispatcher's description and prompt lists the inputs it requires, filled in at install time from the same table the gate enforces, and the runner's own refusals name the input, an example value and what to do about it. A caller no longer learns the contract by being refused.
- A failed `codex-build` reports what it left in the worktree, the way a quota-exhausted run already did. "The work was not done" is not "the tree is clean", and where no snapshot exists the line says so instead of claiming there were no changes.
- The installation record stores a list of hooks rather than a single hook, so a host can register more than one. Records written by earlier versions are read as a one-element list.

## [0.1.2] - 2026-08-04

### Fixed

- A damaged ownership registry no longer breaks the command that reads it. Every command parses the registry before its first write, `doctor` reports the damage as a failed check while still printing the other eight, and `uninstall` finishes removing the package but keeps the shared rules file, because ownership is unknown and disarming another installation is worse than leaving a file behind. Until this release an `uninstall` on a damaged registry stopped after the hook was gone, leaving the host with every package file and no reply guard.
- Owner updates are written through a temporary file under a lock, so two installers running at once merge instead of overwriting each other. The lock expires: an interrupted run used to leave it behind, and every later install and uninstall then died on it until someone deleted the file by hand.
- Installation claims its share of the rules file before writing anything. Claiming it last meant a failure at that step left a fully installed host missing from the registry, and the next uninstall elsewhere would delete the rules out from under it.

## [0.1.1] - 2026-08-04

### Fixed

- Two runners starting at the same moment in equally named repositories no longer fail on the exclusive writes that assign a runs directory: the runner that loses either race now reads the marker the winner wrote and takes the next candidate, which is the collision the marker was introduced to survive.
- A repeated order is answered from its newest run instead of the pass before it: while a continuation was in flight, repeating the command returned the previous run's verdict as if it described the current one.
- Uninstalling one installation no longer takes the Codex rules file away from every other installation on the machine. The file lives in `CODEX_HOME`, which is shared by every host, while ownership was recorded per host and two installations of the same version share a fingerprint — so removing a project-scope or throwaway host silently left the remaining ones running Codex without the execpolicy that forbids destructive repository work. Ownership is now tracked next to the file itself, and the last owner to leave is the one that removes it.

## [0.1.0] - 2026-08-04

### Added

- Three dispatcher agents for reconnaissance (`codex-scout`), scoped implementation (`codex-build`), and independent review (`codex-review`), each with a structured response contract.
- A delegating runner that separates the launcher from a detached worker, preserves run artifacts after a dropped call, and supports configurable artifact roots.
- A zero-dependency `codex-bridge` CLI with `install`, `uninstall`, `update`, and `doctor`, including user/project scopes, dry runs, force handling, idempotent installs, hook merging with backups, and manifest-based ownership tracking.
- A reply guard hook that blocks dispatcher replies that do not match the recorded run state or required response shape.
- Run-chain and busy-tree lock protections: repeated work is linked across runs, an unfinished chain requires explicit `--continue`, and concurrent writing runs for one repository are refused before Codex starts.
- Scope and coverage validation: implementation changes must stay within the declared scope, report/worktree mismatches fail the run, and reconnaissance reports must account for all requested subquestions.
- Package-managed Codex execution rules that forbid history-, branch-, index-, and worktree-destructive operations, writes inside `.git`, and other unsafe repository mutations while leaving the operator's existing rules untouched.
- A 400-line source-file size gate with explicit rationale required for exclusions.
- Asynchronous run start: the launcher reports the run folder and returns instead of holding the caller for the length of the run, and repeating the same order attaches to the run already in flight rather than paying for a second one.
- Per-mode time budgets that end a run and its whole process tree at a deadline, plus a `stop` subcommand for closing a run that wedged anyway.
- Explicit reconnaissance subquestions through a mandatory, repeatable `--question` flag, so coverage is counted against what was ordered rather than against prose the dispatcher rewrote.
- An `answerLanguage` configuration key that fixes the language of a run's answer instead of leaving it to the model.

### Changed

- Run identity now includes an orchestrator-issued mandatory `--order-id`, stored with run state and used alongside the task identity to detect repeats even when a run is renamed.
- A repeat of an order is now continued at most once, and only behind a run that already carries a verdict, so a dispatcher can no longer restart itself into a chain of paid runs.
- A run left behind by a dropped call is now closed with a `FAIL` verdict that names what it left in the worktree, instead of staying open with no account of its work.
- Runs now snapshot both branch and `HEAD` before and after execution; branch changes, detached `HEAD`, and commit drift are treated as failures, with preflight refusal for a subsequent run when an abandoned run left repository state out of sync.
- English-language prompts and runner/command output are shipped for the three dispatchers and their supporting commands.
- Installation updates track installed file contents so outdated package files can be refreshed without overwriting hand edits unless `--force` is requested.

### Fixed

- Prevented environment and service writes from being misreported as delegated work while keeping them visible in run results.
- Prevented different repositories with the same directory name from sharing run history.
- Prevented malformed state files, including files with a byte-order mark, from silently bypassing abandoned-run detection, busy-tree locking, and chain lookup.
- Fixed diagnostics to report the run folder actually used by the runner and to continue reporting remaining checks when a project marker is unreadable.
- Fixed reported file paths to keep the spelling on disk instead of the case-folded form used for matching, so a reply names a path that exists on case-sensitive filesystems.
