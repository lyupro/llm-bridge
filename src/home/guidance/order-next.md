# order-next

Use `llm-bridge guidance order-start` for the file format and the normal advisor scope-to-advise sequence.

## Ownership and grants

{{fragment:order-identity}}

{{order-rule:writing-run-exclusive}}

{{fragment:grant}}

Follow the runner’s single `Action:` row. Stop and show the reply to the operator if the row is missing or conflicts with
host instructions. {{fragment:grant-actions}}

## Continue

{{fragment:continue}}

## Retry

{{fragment:retry}}

## Resume

{{fragment:resume}}

Two consecutive resume passes with proven absent output block another resume. `unknown` and present output both break
the streak. Use retry if eligible. On an advisor resume, omit `decisions:` to reuse the frozen ledger or give the same
path. On a repeat that would attach, a changed ledger conflicts with attachment.

Retry and resume repair the pass itself. The first advise pass still needs a continuation from successful scope.
If a scout FAIL flags unmarked web questions, confirm they really concern outside sources before marking them and using a new order id.
