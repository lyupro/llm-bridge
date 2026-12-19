# records

Find run artifacts through runner receipts and the project inventory without naming or deriving a run-store root.

## Find a run

Use the absolute run-folder path printed in the runner's `RUN=` or `ATTACH=` line. Keep that returned path as the run identity; do not reconstruct it from a timestamp, project name, package installation, home directory or another run.

For earlier runs, use `llm-bridge projects [<project>] --json`. Use the run object's `path` field, which is the absolute run-folder path. If no project is supplied, first find the project in the inventory; do not concatenate names to invent a path.

Render the selected run with `llm-bridge read <run>`, passing the returned run path. This renders its structured event stream. The inventory and receipt are the lookup contract; diagnostics are not a substitute for them.

## Read the artifacts

A started run records its lifecycle and output in its run folder:

- `meta.json`: agent, phase and final status; use it to identify an advisor advise pass before citing it in `advice:`.
- `status.json`: lifecycle state (`running`, `finished`, `failed` or `abandoned`) and runner PID.
- `task.md`: the task the runner assembled for the executor, not a byte copy of the orchestrator's task file.
- `result.json`: structured scout, build or advisor result; build includes `summary`, `changes`, `verify_command`, `verify_passed`, `leftovers` and `report_markdown`.
- `review.json`: the review agent's structured result instead of `result.json`. {{review-required-fields}}. Use `llm-bridge report export <run> <path>` to copy the review's attested Markdown report into the repository.
- Read `llm-bridge report essence <absolute run folder>` first for the recorded verdict and the key fields of the answer. Use the full path from the receipt. The output is capped at 8192 UTF-8 bytes and points to the detailed report. Open the full report only for an unresolved point.
- `report.md` holds the report. The runner extracts a scout or build result's `report_markdown` and renders the arbiter, advisor `advise` and review reports from their structured answers. Use `llm-bridge report export <run> <path>` for OK `codex-arbiter`, `codex-scout`, `codex-advisor` (`advise`) and `codex-review` runs with `meta.json#report_sha256`. Advisor `scope` only produces the structured answer. An OK scout, advisor `advise` or review with `meta.json#report_unavailable` has a complete structured answer and no attested Markdown to export.
- An OK arbiter with `meta.json#probes_sha256` has its full probe blocks in `probes.md`. The report cites that digest, and exporting to `<path>.md` also writes `<path>.probes.md` after verifying both files. Transport cleanup keeps both. With `meta.json#probes_unavailable`, the full blocks are inline and export copies the report alone.
- Use `llm-bridge report reconstruct <absolute run folder> <path>` for an OK scout, advisor `advise` or review with no `report_sha256`. Use the absolute path from the receipt, even after transport pruning. The command renders unattested Markdown in the repository. New verdicts carry `meta.json#answer_sha256`, the digest of the exact bytes judged. The reconstructed report marks a matching source or an unverified source from a verdict without a digest.
- `encoding.json`: build encoding evidence; tier A proves an existing line was replaced with its mojibake image and causes `FAIL`, keeping the edits in the tree. Read the named locations and the Action row before repair or acceptance. Tier B is suspicion only: the successful build reply's separate `Encoding:` row asks you to check before accepting and never changes status. Missing or unusable evidence is ignored.
- `events.jsonl` and `stderr.log`: transport evidence for progress, deadline or startup failures.
- `raw.log`: transport evidence when present; retention may remove it.

A failed or interrupted run may have no complete result. Read the recorded status and available evidence rather than treating a missing report as an empty successful run.

## Resumed runs

A resumed pass gets its own new run folder. Its `status.json` records `resumed_from` naming the parent run. A granted resume saves the task body as `resume-note.md` in the new run folder; the resumed run never reads that note and reuses the named run's frozen task and inputs. Cite and read the newest run of the chain, not the parent.

## Availability verdicts

Every non-OK reply and every refusal carries one `Action:` row with the next step; it neither grants recovery nor overrides a grant line.

`LIMIT` means the ChatGPT quota window is exhausted, not a task defect. For a writing run, also check the runner's indication of whether the tree was touched.

`UNAVAILABLE` means Codex is signed out on this host; the task could not run. A pre-start availability refusal may leave no run folder. Neither verdict is a reason to retry the same bridge: the reply shows a handoff line instead of a grant, and the runner refuses continue:, retry: and resume: under that order id before start. To return the work after quota or access returns, commission a new order id with one continue: naming the last run and the identical task; an advisor starts that order at scope. Preserve the verdict and any existing artifacts.

`CAPACITY` (exit 6) means the role's model is overloaded right now, not a task error: wait or change the role's model (`/llm-bridge:model`), then repeat the order once with `retry:`; never `resume:` it. A second `CAPACITY` of the same order goes to the next executor. The reply has no ready grant line on purpose; the runner refuses `resume:` of a CAPACITY run and refuses a second consecutive capacity retry as `capacity-repeated`. Preserve the verdict and artifacts.

A `FAIL` whose Action names the output limit means the order was too large for one answer: narrow it and use `retry:` with the revised task; never `resume:` it, which sent OW-078's resumed pass into the same ceiling.

A refusal starting `Codex CLI readiness unconfirmed:` is not `UNAVAILABLE`: it leaves no run folder and costs no quota. Do not skip the bridge; follow its `Action:` row — check `codex --version` for up to ~2 minutes. When it answers, repeat the same order exactly once; if it does not, hand the order to the next executor and name that in the summary. If the repeat gets the same refusal, hand the order to the next executor as well; no second repeat.
