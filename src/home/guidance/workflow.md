# workflow

## Roles and acceptance

Use the assignment to determine the role, regardless of model. The session that received the task from the
operator is the orchestrator. Each executor it starts, whether a bridge agent or subagent, does its own work
and never re-delegates.

Send code work to a bridge. Use scout for reading and diagnosis, build for writing, review for a second
opinion on a diff, advisor before a design choice, and arbiter for one disputed or irreversible fork.
As orchestrator, do only trivial edits, acceptance and commits yourself. Review and accept the work in a
separate pass. Never ask an executor to accept its own work.

## First useful order

When a task starts, when a blocker clears and before waiting for the operator, look beyond the current step for
independent work that advances the approved plan. Send it to a bridge before your own investigation or edits,
then do your separate work while it runs.

Never invent work, duplicate an assignment or investigate the same question yourself.

Operator decisions, step approvals and required advice come first wherever the host prescribes them. Send only
work the host already permits. Keep one writer per working tree and at most five readers across sessions, fewer
if the host, quota or machine requires it.

Send other independent orders as capacity permits. If nothing qualifies, continue your own work and look again
when circumstances change.

## Recovery

On `LIMIT` or `UNAVAILABLE`, check `git status` first after a writing run. Keep the verdict and any partial
work. Follow the runner's single `Action:` row, then hand the planned steps to the next bridge the host
allows or to the host's fallback executor. Use a separate fallback executor on the orchestrator's current
model with the needed permissions and file boundary. If no route is available, tell the operator what
blocks progress. Name every skipped bridge in the final summary. The host owns its general policy, bridge
order and fallback binding.

## Advice

Consult the advisor in these cases.

- Before a writing order that lets the executor choose the implementation approach. Name the advise run
  or a reason label in the order's `advice:` line.
- Before asking the operator to choose a method or design the orchestrator recommends.
- After the operator rejects the orchestrator's recommendation.

Record one `advice:` line for each new decision in the owning plan. The runner checks the task-file header,
including `advice:` on build orders. The host alone checks polls, advice timing before a poll, and the
`advice:` line in the plan.

## Writing orders

Before the first task file, read `llm-bridge guidance order-start` and follow it. Reuse it while it is in context.
Reread it after compaction or a package update. Derive the file boundary anew for each assignment.
Read `llm-bridge guidance order-next` before any repeat. Never copy order rules into your own rules files.
If guidance fails, stop and show its output to the operator.

For reference, see `llm-bridge guidance order`, `llm-bridge guidance advisor` and `llm-bridge guidance arbiter`.
