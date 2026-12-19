# order-next

Use `llm-bridge guidance order-start` for the file format and the normal advisor scope-to-advise sequence.

## Ownership and grants

{{fragment:order-identity}}

{{order-rule:writing-run-exclusive}}

{{fragment:grant}}

Follow the runner’s single `Action:` row. Stop and show it to the operator if it is missing or conflicts with
host instructions. {{fragment:grant-actions}}

## Continue

{{fragment:continue}}

## Retry

{{fragment:retry}}

## Resume

{{fragment:resume}}

After two consecutive advisor resume passes with `pass_output.state: absent`, only retry remains. An `unknown`
state never counts. Model output resets the count. Changing an advisor ledger on a repeat needs a new id.

Retry and resume repair the pass itself. Advise still needs a continuation from successful scope.
If a scout FAIL tells you to mark questions, correct the markers and use a new order id.
