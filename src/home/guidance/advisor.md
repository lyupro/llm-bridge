# advisor

Use a scope pass and a granted advise pass under one order id to obtain an evidence-backed design recommendation.

## Two phases, one order

Start with `phase: scope`. This read-only pass checks whether the supplied paths cover the question and names missing paths and expected risks.

Continue with `phase: advise` under the same order id. Its task-file header must contain a `continue:` grant naming the successful scope run by its bare run-folder name (the last segment of the `RUN=`/`ATTACH=` path, never a path), with a reason for proceeding: `continue: <run folder> — <reason>`. The grant authorizes the second phase; a successful scope result alone does not grant it.

`OK — scope: sufficient` means the supplied context covers the question. `OK — scope: insufficient; N paths named` with a `Missing:` line is also success: it identifies the context advise needs. It is not FAIL or LIMIT. The advise boundary includes the original paths and that scope result's `missing_paths`.

Never continue a successful scope as another scope: that would consume the continuation intended for advise. Repair a failed scope or advise pass under the same order id: `retry: <run folder> — <reason>` repeats the failed pass on a fresh thread; `resume: <run folder> — <reason>` continues that pass's own Codex thread with its frozen task and inputs.

Use `resume:` only when the run meets the `resume-grant-usable` rule: it is the last run of the chain, has a finished non-OK verdict with its worker stopped, is eligible by its recorded stop facts, and its Codex thread has not advanced since it stopped. A failed reply prints a ready grant line when one applies; copy that line instead of composing one.

After two consecutive resume passes with `pass_output.state: absent`, only `retry:` remains; `unknown` never counts and model output resets the count. Send the original order file again with the ready retry line (same question, options, paths and `decisions:`; the rendered task is kept in `task-original.md`), because retry starts a fresh thread using the new order file's body and current settings.

Neither `retry:` nor `resume:` authorizes the next phase; advise still needs `continue:` naming the successful scope run. A changed question needs a new scope pass.

## Task-file bodies

Both phases use the following body form after the lowercase header and a blank line:

```markdown
## Question
Which boundary should own the validation contract?

## Options
- local-boundary: Keep validation within the owning component.
- shared-contract: Share validation between the consuming components.

## Paths
- src/component.mjs
- tests/component.test.mjs
```

`## Question` contains the design question. `## Options` contains at least two unique option ids matching `[a-z0-9][a-z0-9-]*`, each on a `- <option_id>: <description>` line. Keep options neutral: no preference markers or wording such as `recommend`, `prefer`, `рекоменд`, `предпочт`, `(✓)` or `★`. Biased or malformed options are refused before quota is spent.

`## Paths` contains at least one repository-relative path, one per list line. In scope, these are the read boundary. In advise, the successful scope run's `missing_paths` are also available. Citations must be real `path:line` addresses within that boundary; invented or out-of-list addresses fail validation.

For the scope task, declare the scope phase in the header and supply this question, neutral options and initial paths. For the advise task, declare the advise phase and the continuation grant in the header, preserving the question and options and incorporating the scope findings.

## Decision ledger

Declare `decisions: <repository-relative ledger file>` in the header of each phase that should check the owning plan's decision ledger. Phases do not inherit this label.

The advise reply's first row includes `Already decided:` with one of these states:
- `found <address>`: read the recorded decision before asking the operator; do not ask again what it already decides. A recommendation that conflicts with it explains the conflict.
- `not-found (not found in the ledger)`: the supplied ledger has no entry for the question.
- `not-checked (no ledger supplied)`: there is no assurance that the question is undecided.
- `legacy result; field absent`: the saved result predates this field.
- `unreadable schema; field not checked`: the saved schema could not be read, so the field was not checked.

`ledger-replaced` means a resume keeps its frozen ledger; another ledger needs `retry:` or a new order id.
`ledger-changed` means a repeat with another ledger needs a new order id.

## Use the answer

An advise answer recommends one option id and explains the choice, rejects alternatives with their costs, gives the strongest counterargument and a pre-mortem of risks. Its short form begins `OK — recommend <option_id>: Already decided: <state> · <text>` and includes `Rejected:`, `Counter:` and `Risks:`. The run folder holds the full `result.json` and, when attested, `report.md`. If the report cannot be attested, the reply points to `result.json` and the advice remains valid.

Use `llm-bridge report export <run> <path>` to copy an attested `advise` report to a Markdown path in the run's repository.

To cite it in a build task, use exactly one `advice:` line whose value is the absolute folder of the successful advise run. Its `meta.json` must identify `codex-advisor`, phase advise, status OK. A scope folder, report filename, failed advise or recommendation text is not a valid advice reference.
