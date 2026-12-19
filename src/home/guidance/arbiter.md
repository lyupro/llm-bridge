# arbiter

Use `codex-arbiter` for a single read-only third opinion on one design fork.

## Task file

The lowercase header requires `order id:`. Optional labels are `repository:`, `slug:`, and
`effort:`. Omit `continue:` and `phase:`.

After a blank line, use these exact headings.

- `## Question` holds the design question.
- `## Options` lists at least two `- option-id: description` items with distinct ids matching
  `[a-z0-9][a-z0-9-]*`.
- `## Trigger` contains exactly one line with a value from the list below.
- `## Position` gives the orchestrator's choice as `option-id: rationale` on the first non-empty
  line, naming an id from `## Options`.
- `## Paths` lists at least one repository-relative path inside the repository, one per `- path`
  item.
- `## Prior runs` lists advisor evidence. Name completed `OK` `codex-advisor` `advise` runs from
  this project with intact results. Use one `- run-folder` item per bare folder name and list
  each run at most once.

The orchestrator's position and earlier advice are inputs to the arbiter. `codex-advisor` stays
blind to them and refuses arbitration orders that carry `## Trigger`, `## Position`,
`## Prior runs`, or `## Operator doubt`.

### Trigger values

- `disagreement` requires at least one completed `OK` `codex-advisor` `advise` run that recommends
  a different option from `## Position`.
- `irreversible` is for a decision that is irreversible or expensive to undo. No prior runs are needed.
- `operator-request` requires at least one completed `OK` `codex-advisor` `advise` run, which may
  agree with `## Position`. Add a non-empty `## Operator doubt` section naming what to examine.

## Repeating an order

Within the project, one exact, case-sensitive `codex-arbiter` order id identifies an arbitration.
Slug and task text never join it to other runs. Advisor runs in `## Prior runs` are evidence
only and stay outside the arbitration's chain.

Resending the same order id and brief attaches to the run in flight or returns its saved verdict.
A changed brief under the same id is refused as a conflict. A new arbitration needs a new order
id, even for the same question.

Repeat a failed pass under the same order id only when the runner offers `retry:` or `resume:`.
Name the failed run in the grant. For `retry:`, resend the original brief to start a fresh thread.
For `resume:`, send a plain note as the body to continue the failed run's own thread.

## Report and export

The arbiter gives one recommendation or a reasoned mix, the rejected options and their costs,
the residual gap of every option, the strongest counterargument, a pre-mortem, and probe
receipts. On an OK run with probes, the runner publishes the full probe blocks in `probes.md`,
then writes `report.md` with one line per probe and the companion's SHA-256. The verdict records
`report_sha256` and `probes_sha256`. If the companion publication fails, the verdict stands,
`report.md` keeps the full blocks inline, and `meta.json` records `probes_unavailable`.

Use `llm-bridge report export <run> <path>.md` to copy the report and its attested companion
(`<path>.probes.md`) into the repository. Export checks both recorded hashes when present.
Editing `report.md` after the verdict also causes redelivery of its `OK` verdict to return `FAIL`.

## Model

The operator sets the role's model with `llm-bridge model set arbiter <model> <effort>`. Without
an arbiter model configured, the run uses Codex's default model.
