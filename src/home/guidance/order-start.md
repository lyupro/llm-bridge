# order-start

## Call and header

{{fragment:call}}

{{fragment:header}}

Use only your row and all required labels, plus advice for builds. Omit grants for fresh tasks.

{{order-header-labels}}

{{order-rule:header-metadata-placement}}

{{fragment:shell-safety}} Forbidden shell sequences are {{shell-unsafe-sequences}}.

{{fragment:repository}}

{{order-rule:effort-value}} {{order-rule:run-slug}} `effort: none` is valid.

{{order-rule:run-phase-required}}

## codex-scout

{{fragment:scout}}

```markdown
order id: inspect-input

## Questions
- Where is input validated?
```

## codex-build

{{fragment:build-boundary}}

<!-- service-folders:begin -->
Keep service folders outside the boundary: `.git/`, `.claude/`, `.codex/`, `.omx/`, `.omc/`, `node_modules/`.
<!-- service-folders:end -->

{{fragment:build-mcp}}

{{fragment:build-advice}} {{order-rule:advice-retired-root}}

Describe the changes and include verification.

{{fragment:verify}}

```markdown
order id: rename-local
scope: src/component.mjs
scope new: tests/component.test.mjs
advice: mechanical

## Task
Rename the local variable and update its tests.

## Verify
node --test tests/component.test.mjs
```

## codex-review

`changeset:` defaults to `uncommitted`. To review a branch diff or commit, use `base:<branch>` or `commit:<sha>`. Say what to check.

```markdown
order id: review-input
changeset: uncommitted

Check for regressions in callers.
```

## codex-advisor

Use `## Question` for the design question in both phases.

{{fragment:options}}

{{fragment:paths}}

{{fragment:advisor-inputs}}

{{fragment:advisor-phases}}

{{fragment:grant}}

{{order-rule:decisions-path}}

```markdown
order id: choose-validator
phase: scope
decisions: docs/decisions.md

## Question
Who owns validation?

## Options
- local: Validate in the owning component.
- shared: Share validation across consumers.

## Paths
- src/component.mjs
```

## codex-arbiter

{{fragment:arbiter}}

Under a new order id, add these sections to the question, options and paths above.

```markdown
## Trigger
irreversible

## Position
local: This limits the cost of changing callers.
```

Read `llm-bridge guidance order-next` before any other continuation, retry, resume or repeat.

A pre-start refusal costs no quota, creates no run folder and leaves the id reusable. Follow the runner’s `Action:` row. For host refusals before the runner starts, see case T06 in `llm-bridge guidance troubleshooting`.
