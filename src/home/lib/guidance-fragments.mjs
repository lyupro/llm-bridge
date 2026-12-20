/** Owns compact order guidance prose. OW-143 D4 reviews it against the catalogue and enforcing code. */
import { attachLabel, runLabel } from './run-receipts.mjs';

export const GUIDANCE_FRAGMENTS = Object.freeze({
  call: 'Write the task file verbatim with your file tool. The only non-blank call line is `task file: <absolute path>`. '
    + 'Give the path unquoted and prefer forward slashes. The path cannot contain double quotes, `$`, doubled backslashes or a final backslash. '
    + 'The dispatcher never reads or writes the file.',
  header: 'Start at line one with consecutive lowercase `label: value` lines at column one. Use each known label once '
    + 'with a real value. Separate the header and non-empty body with a blank line. '
    + 'Review `changeset:` accepts `uncommitted` (default), `base:<name>` or `commit:<id>` with no whitespace.',
  'shell-safety': 'Keep header values short. The list applies to the call and headers except `mcp:`, `advice:` and grants.',
  repository: 'The task file’s Git worktree determines the repository. `repository:` names an absolute existing directory '
    + 'and is required when the task file is outside Git. If the task file is in Git, the directory must share its root. '
    + 'Except for `.` and `..`, segments cannot end in a dot or space.',
  scout: 'Include a non-empty `## Questions` section. In any Questions section, write one Markdown list item per '
    + 'question (a dash, asterisk or number with a dot). Only the author marks questions. Use at most one marker at '
    + 'the start, followed by whitespace and question text. Unknown leading bracket tokens made of letters, spaces, '
    + 'hyphens or underscores, and misspelled or misplaced kind markers, are refused.\n\n'
    + '- `[context-only]` asks about startup context without repository commands.\n'
    + '- `[web-research]` requires a completed search in this run or its proven resume chain. Each marked answer needs a bare '
    + 'absolute HTTP(S) URL or a complete Markdown link to one. Match a search hostname, ignoring case and leading '
    + '`www.`. If searches expose no URLs, either form works with any valid absolute HTTP(S) target (`binding: unavailable`).\n'
    + '- Leave repository questions and questions spanning code and web unmarked. They require repository commands.',
  'build-boundary': 'Set the smallest authorized boundary, including affected callers. Respect path, transfer and sandbox limits. '
    + 'Poll only on unresolved product or behavior decisions and their effects. '
    + 'Read-only grants cannot authorize a build.\n\n'
    + 'Give `scope:` at least one pattern. Every `scope:` pattern must match an existing path. On a fresh order, '
    + 'each `scope new:` pattern must match no existing file. Paths outside these labels are off limits. '
    + 'Use comma-separated UTF-8 repo-relative file patterns with forward slashes and no line breaks or parent segments. '
    + 'Name a file or glob a directory. Follow the scope-check reason and action.',
  'build-mcp': 'Builds disable personal MCP servers by default. To keep servers, give `mcp:` exact names, '
    + 'comma-separated without empty names, duplicates or control characters. Changing only MCP keeps the same task identity.',
  'build-advice': 'Give every build one non-empty, single-line `advice:` header. Use the absolute folder of an OK '
    + '`codex-advisor` `advise` run confirmed by `meta.json`. For work without design choices, use `mechanical`, '
    + '`revert`, `docs-only` or `test-only` as applicable.',
  verify: 'If you include `## Verify`, write one non-empty command line. Blank lines are ignored. Put it last or close it '
    + 'with a heading at the same or a higher level. Other non-empty lines in the section count as extra lines.',
  options: 'In `## Options`, list at least two options as `- option-id: description` with distinct ids matching '
    + '`[a-z0-9][a-z0-9-]*`. Keep advisor options neutral on every line. Avoid preference markers or wording such '
    + 'as `recommend`, `prefer`, `рекоменд`, `предпочт`, `(✓)` or `★`.',
  paths: 'In `## Paths`, give at least one repository-relative path as a `- path` item, one per line.',
  'advisor-inputs': 'Reserve the Trigger, Position, Prior runs and Operator doubt headings for arbiter orders.',
  'advisor-phases': 'Start with `phase: scope` to check the read boundary and predict risks. '
    + '`OK — scope: sufficient` and `OK — scope: insufficient; N paths named` with a `Missing:` line both pass. '
    + 'For the continuation, use `phase: advise` with the same order id. In `continue:`, give '
    + `the OK scope run’s folder (last segment of its \`${runLabel()}\` or \`${attachLabel()}\` path) and a reason. `
    + 'The saved scope result must be readable and intact. Keep the question and options. '
    + 'Advise can read the original paths and the scope result’s `missing_paths`.\n\n'
    + 'Declare the plan’s ledger with `decisions:` in each phase that should check it. Phases have no inheritance. '
    + 'Cite real `path:line` addresses within the read boundary or ledger.',
  arbiter: 'Use a non-empty `## Question`, the same `## Options` item syntax and `- path` items in `## Paths`. Add '
    + '`## Position` with `option-id: rationale` on its first non-empty line. Use a listed id and a non-empty rationale. '
    + 'Add `## Trigger` with one of these values on its only non-empty line.\n\n'
    + '- `disagreement` requires at least one prior run recommending an option different from Position.\n'
    + '- `irreversible` is for decisions that are irreversible or expensive to undo. Prior runs are optional.\n'
    + '- `operator-request` requires at least one prior run (which may agree) and a non-empty `## Operator doubt`. '
    + 'Omit that section for the other triggers.\n\n'
    + 'Under `## Prior runs`, cite completed OK advisor advise runs in this project’s runs root with intact '
    + 'results. Use one `- run-folder` item per bare folder name. Avoid duplicates, symlinks and junctions.',
  grant: 'When granting a pass, use one label from the agent’s row. Write `folder — reason` with a bare run folder '
    + 'using ASCII letters, digits, dots, underscores or hyphens, excluding `.` and `..`. Give a non-placeholder '
    + 'reason. A spaced hyphen or a colon also works.',
  'order-identity': 'The latest recorded pass of an order owns its id in the project. Give new work a new id. Launch only one '
    + 'run per id at a time. Resending the same call and task for an in-flight run attaches without spending quota. '
    + 'For agents other than arbiter, another pass for the same task needs the appropriate orchestrator grant, even if '
    + 'the slug changes. Continue authorizes the next pass. Retry and resume repair the named pass.\n\n'
    + 'An arbitration is identified by its exact, case-sensitive arbiter order id in the project. The slug '
    + 'and task text never join it to other runs. Prior runs are evidence outside its chain. An identical '
    + 'brief attaches or returns the saved verdict. A changed brief conflicts. Give a new arbitration a new '
    + 'id, even for the same question. Arbiter accepts only `retry:` or `resume:` to repair a failed pass.',
  'grant-actions': 'For grant repair, use the latest recorded run and its outcome. '
    + 'Use the ready grant line when offered. A ready continue uses the supplied reason or falls back to the recorded reason. '
    + 'A ready retry gives the reason and the failed pass’s order id. After LIMIT or UNAVAILABLE the '
    + 'ready line names a handoff. Without a run there is no ready grant.',
  continue: '`continue:` authorizes the next pass. State the next work in the body. Only the orchestrator '
    + 'grants it, naming the existing last run in the chain after a finished verdict and stopped worker. '
    + 'An order gets one continuation. Use a new id for further passes.\n\n'
    + 'After LIMIT or UNAVAILABLE, preserve the verdict and partial work, and follow the host-authorized '
    + 'handoff. That order id accepts no further grant. After quota or access returns, a new id may continue the last '
    + 'run with the identical task for roles that accept `continue:`. Give a fresh arbitration a new id and omit the grant. '
    + 'Under a new id, advisor may continue the last scope run as scope. Within one advisor order, `continue:` '
    + 'moves scope to advise.',
  retry: '`retry:` starts a fresh thread with the submitted body and current settings. Keep the failed pass’s '
    + 'order id, agent and phase. Use it for the last run in the chain after a finished FAIL or CAPACITY with '
    + 'the worker stopped. Two consecutive overloads in the same order bar another retry. An overload is CAPACITY '
    + 'or a FAIL with capacity-then-silence. The gate checks only the named run’s retry predecessor. If that '
    + 'run is recorded but its verdict cannot be read, submit a new order. After capacity-then-silence, '
    + 'pin a model for this role (/llm-bridge:model) that differs from the recorded model and present the same '
    + 'retry grant again. If the failed model is unknown, wait and submit a new order later.\n\n'
    + 'Resend the original arbitration brief. For advisor, resend the original order with the same question, '
    + 'options, paths and `decisions:` (the rendered task is in `task-original.md`). Advise retains its '
    + 'original scope base. A changed question needs a new scope pass.',
  resume: '`resume:` is read-only and uses the named pass’s own Codex thread. Use the same order id, agent '
    + 'and phase, and the last run in the chain after a finished failure with the worker stopped. LIMIT, '
    + 'UNAVAILABLE and CAPACITY block resume. The recorded stop facts must allow resume, the thread must '
    + 'not have advanced, and the frozen inputs must be usable.\n\n'
    + 'Write a non-empty plain body note for the record. It is saved as `resume-note.md` with surrounding blank lines '
    + 'trimmed and never read by the resumed run. It uses frozen inputs, including questions, options, paths, '
    + 'verification and ledger. Questions, Options, Paths and Verify headings in the note are refused. '
    + 'To change inputs use retry where allowed or a new order id.',
});
