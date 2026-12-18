# order
Write a task file that gives each dispatcher the complete order and the build's file boundary.

## Call and header

The call is exactly one line: `task file: <task-file path from the orchestrator>`.
The dispatcher never creates, reads or rewrites it. The whole order lives in that file's header.
The runner checks the header, never the dispatcher. Free text belongs in the task file.

Start at the first line with consecutive lowercase `label: value` lines, then a blank line and the task body.
The header ends at the first line that is not a recognized label line, including a blank line.

{{order-header-labels}}

The table lists the labels registered by the order schema, and every `codex-build` header also carries exactly one `advice:` line (see [Advice](#advice)) because its own gate checks it separately from the schema.

`decisions` names one repository-relative decision-ledger file of the owning plan so the advise answer reports whether the question is already decided there; declare it in each phase that should check the ledger, as phases do not inherit it. Omit it when there is no ledger.

The three grant labels are conditional when this pass continues or repeats a named run: `continue` names the continued run; `retry` repeats a failed pass on a fresh thread; `resume` continues a failed read-only pass in its own Codex thread; neither `retry` nor `resume` authorizes the next pass.
Under `resume:`, the task body is a plain note for the record, saved as written (surrounding blank lines trimmed) as `resume-note.md` in the new run folder and never read by the resumed run, which reuses the frozen questions, options, paths and verification of the named run.
Questions, Options, Paths and Verify headings in that body are refused before start; a changed task needs `retry:` or a new order id.
For advisor, pass `scope` first, then `advise` with a `continue:` grant naming the scope run of the same order.

The task file's git worktree determines the repository; optional `repository` must name an absolute existing directory whose git root is that same worktree. The label is required for a task file outside git or a task piped on stdin; `slug` names this pass without replacing the order id.
The runner checks accepted `effort` values. `changeset` is `uncommitted`, `base:<branch>` or `commit:<sha>`.
Personal MCP servers are off by default for builds. Use `mcp: browser` or list exact names separated by commas to keep those servers available.
Changing only `mcp` leaves the task hash and repeat-order check the same, so another run still needs the usual grant.
Forbidden shell sequences are {{shell-unsafe-sequences}}.
`phase: scope` and `effort: none` are real values, not placeholders.

## Scout question kinds

In `## Questions`, a question may start with exactly one orderer marker followed by a space and question text.
`[context-only]` asks about the startup context; no command is needed.
`[web-research]` asks about web sources. The run must complete at least one web search, and each marked answer
must include an evidence item consisting of a bare absolute HTTP(S) URL or one complete inline Markdown link
with a bare absolute HTTP(S) target. The target hostname must match a hostname returned by a completed search
across the resume chain (case-insensitive, ignoring leading `www.`). If completed searches expose no URLs,
either form with any valid absolute HTTP(S) target suffices (`binding: unavailable`).
Unmarked questions require repository commands; a question about both code and the web stays unmarked.
Only the orderer marks questions; the scout cannot. Misspelled or misplaced markers (`[Web-Research]`,
`[web research]`, not at the start, no space or no text after it) are refused before start without quota.
After a FAIL whose Action says questions were not marked, mark them and send a new order under a new order id;
an unchanged retry fails the same way.

## File boundary

For an assigned build, the orchestrator selects the smallest complete set of paths within the current
authorization. Put existing files in `scope` and new files in `scope new`. When continuing the parent
conversation or preparing another order, reread this topic and derive the boundary from the current assignment.
Routine file selection needs no operator vote. Ask the operator only about an unresolved product or behaviour
decision and its consequences. Explicit operator prohibitions on paths, the terms of a data-transfer consent
and host sandbox decisions still apply. An earlier read-only advisor or scout grant does not authorize a build.
A completed read-only pass does not require a vote on files for a separately authorized build. Continuing the
parent conversation does not grant the runner's `resume:`.

`scope`: Comma-separated globs relative to the repository root, listing every file the run may touch — including each caller of what changes, not only the file being edited. Anything outside the list fails the run.

`scope new`: Comma-separated globs for new files this build may create, relative to the repository root.
Paths listed in `scope new` are already inside the run's boundary, so they are not repeated in `scope`.
<!-- service-folders:begin -->
Never name service folders in scope: `.git/`, `.claude/`, `.codex/`, `.omx/`, `.omc/`, `node_modules/`.
<!-- service-folders:end -->

Example build header. Replace the `advice:` placeholder with the absolute folder of an OK advisor `advise` run.

```text
order id: order-schema-boundary
scope: src/home/lib/order-schema.mjs
scope new: tests/order-schema-boundary.test.mjs
advice: /example/project/replace-with-ok-advisor-advise-folder

```

## Advice

Every build task header contains exactly one `advice:` line.

## Verify

Put the verification command in the task file under a `## Verify` heading.
The dispatcher never reads that file and never puts the command on the command line.

## Rules the runner enforces

These are the rules a pre-start refusal names.

{{order-rules:all}}

## Free refusals

A pre-start refusal creates no run folder and spends no quota; the same order id remains reusable for the corrected order.
A refusal is the dispatcher's whole answer, not a reason to change the call or task file and retry itself.
Each refusal ends with one `Action:` row naming the next step; the orchestrator, not the dispatcher, follows it.
Repeating the same call for a run already in flight joins that run and costs no quota; a different piece of work needs a new label.

A refusal by the host itself arrives before the runner starts and without an `Action:` row. Follow case T06 in `llm-bridge guidance troubleshooting` and never retry around the refusal.
