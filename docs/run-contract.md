> This is a repository snapshot. On a host, `llm-bridge run --help` describes the installed contract.

```text
Usage: llm-bridge run --agent <agent> --task-file "<absolute-path>" [--no-wait]

Flags:
  --agent      Select the agent type to run.
  --task-file  Provide the absolute path to the task file written by the orchestrator.
  --no-wait    Return right after the launch receipt instead of waiting for the verdict.

Agent types: codex-scout, codex-build, codex-review, codex-advisor, codex-arbiter

Exit codes:
  0  OK           A first call only confirms launch, while a call that waited for or attached to a finished run confirms the contract through its artifacts.
  1  FAIL         The run failed, or preflight refused a valid order because of the host or tree.
  2  USAGE        An argument error requires rewriting the order.
  3  LIMIT        ChatGPT quota is exhausted without a task failure.
  4  PENDING      With --no-wait only, this call outcome indicates a run in progress or no run.
  5  UNAVAILABLE  Codex is signed out, so hand off to the next executor (a PATH miss is a free refusal).
  6  CAPACITY     Model capacity prevents execution, so wait or switch the role model, retry once, and hand off if capacity is still unavailable.

First call and repeat:
  Exit 0 on a first call confirms launch only. The run records its outcome.
  Repeating the identical call attaches to the same run, waits for it to finish, and exits with the code for the recorded outcome.
  With --no-wait, a run still in progress or no run for the order id causes the call to print a notice and exit immediately with PENDING without starting a run.
  A repeat never starts a second run.

Receipts:
  Read these receipt and notice lines from stdout:
  RUN=<run-dir> order-id=<order-id> run-id=<run-id>
  STARTED agent=<agent> slug=<slug> order-id=<order-id> worker-pid=<worker-pid>
  To get the verdict, repeat the identical command with the same `order id:`; it will attach to this run and will not start a second run.
  ATTACH=<run-dir> order-id=<order-id> started=<started> run-id=<run-id>
  This is the answer of the previous run started at <started>; no new work was started.
  The run-id field is printed only for an attempt with a recorded ID, always appears last, and supplies the <runId> accepted by llm-bridge runs show <project> <runId> --json.

Recorded statuses:
  OK, FAIL, LIMIT, UNAVAILABLE, CAPACITY
  USAGE, PENDING are call outcomes and are never recorded statuses.

LIMIT:
  LIMIT is reported only after Codex reports a quota failure. It is never predicted.
  LIMIT is distinct from CAPACITY.
  After LIMIT, hand the work on without repeating the call.
  After LIMIT or UNAVAILABLE, no `continue:`, `retry:` or `resume:` under that order id is admitted.
  Once quota or access returns, the orchestrator may commission a new order id with one `continue:` naming the last run and the identical task; an advisor starts that order at scope.

Run rows:
  llm-bridge projects --json uses these keys in each run row, in order:
  run, path, agent, verdict, tokens, size, live, order_id, phase, schema, runId, orderId, lifecycle, outcome, outcomeReason, endCause, repositoryIdentity
  Keys are only ever added.
  llm-bridge projects <project> --json --order <id> returns rows whose order_id
  equals <id> exactly (case-sensitive, after trimming whitespace from <id>), plus every row
  whose order_id is null, in folder-name order. It never picks a latest run.
  For a sealed attempt, the order comes from the stored record that runs show prints.
  A row with order_id null is a run folder whose order could not be read or a sealed
  attempt recorded without an order.
  Stop and inspect that folder before acting on the order.
  [] means every run folder of the project was listed and each had a readable order_id
  different from <id>.
  Exit 1 (unknown project, a project folder that cannot be listed, or an installed home
  without the filter) prints no rows. Never read it as [].

Parallel calls:
  Read-only runs may run alongside each other and alongside one writing run.
  Each working tree allows one writing run at a time.
```
