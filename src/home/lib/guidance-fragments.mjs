/** Owns the compact order guidance prose shared by views or covering several catalogue rules at once. */
import { attachLabel, runLabel } from './run-receipts.mjs';

export const GUIDANCE_FRAGMENTS = Object.freeze({
  call: 'Write the task file verbatim with your file tool. Call with one line, `task file: <absolute path>`, '
    + 'safe inside shell double quotes. Use forward slashes and avoid quotes and `$`. '
    + 'The dispatcher never reads or writes the file.',
  header: 'From line one, put consecutive lowercase `label: value` lines at column one. Use exact known '
    + 'labels once each with real non-empty values. The first unrecognized line ends the header. '
    + 'Add a blank line, then the non-empty body with the free text.',
  'shell-safety': 'Keep header values short. These shell restrictions also apply to the call.',
  repository: 'The task file’s Git worktree determines the repository. If supplied, `repository:` names an absolute '
    + 'existing directory with that same Git root. It is required for a task outside Git or on stdin. Except for '
    + '`.` and `..`, segments cannot end in a dot or space.',
  scout: 'Include a non-empty `## Questions` section. In any Questions section, write one Markdown list item per '
    + 'question (a dash, asterisk or number with a dot). Only the author marks questions. Use at most one marker at '
    + 'the start, followed by whitespace and question text. Unknown leading bracket tokens made of letters, spaces, '
    + 'hyphens or underscores, and misspelled or misplaced kind markers, are refused.\n\n'
    + '- `[context-only]` asks about startup context without repository commands.\n'
    + '- `[web-research]` asks about web sources. The run must complete a search. Each marked answer needs a bare '
    + 'absolute HTTP(S) URL or one complete Markdown link with that target. The hostname must match a completed '
    + 'search across the resume chain, ignoring case and leading `www.`. If searches expose no URLs, either form '
    + 'with any valid absolute HTTP(S) target serves as evidence (`binding: unavailable`).\n'
    + '- Leave repository questions and questions spanning code and web unmarked. They require repository commands.',
  'build-boundary': 'For every assignment, the orchestrator derives the smallest complete boundary the current '
    + 'authorization allows, including affected callers. Respect operator path restrictions, data-transfer consent '
    + 'and the host sandbox. Poll only on unresolved product or behavior decisions and their effects. '
    + 'Read-only grants cannot authorize a build.\n\n'
    + 'Give `scope:` at least one pattern matching an existing path. Use `scope new:` only for patterns with no '
    + 'existing file on disk. Paths outside these labels are off limits. '
    + 'Use comma-separated UTF-8 repository-relative file patterns with forward slashes, no line breaks or parent '
    + 'segments. Name a file or glob a directory. Correct refused patterns using the scope-check reason and Action.',
  'build-mcp': 'Builds disable personal MCP servers by default. To keep servers, give `mcp:` exact names, '
    + 'such as `browser`, comma-separated without empty names, duplicates or control characters. '
    + 'Changing only MCP keeps the same task identity.',
  'build-advice': 'Give every build exactly one non-empty, single-line `advice:` value in the header. Use the '
    + 'absolute folder of an OK `codex-advisor` `advise` run whose `meta.json` confirms it. For work without '
    + 'design choices, use `mechanical`, `revert`, `docs-only` or `test-only` when it applies.',
  verify: 'Put exactly one non-empty command line under `## Verify` in the task file. Blank lines are ignored. '
    + 'Put it last or close it with a heading at the same or a higher level. Any other non-empty line '
    + 'counts as a second line.',
  options: 'In `## Options`, list at least two distinct options as `- option-id: description` with ids matching '
    + '`[a-z0-9][a-z0-9-]*`. Keep advisor options neutral on every line. Avoid preference markers or wording such '
    + 'as `recommend`, `prefer`, `рекоменд`, `предпочт`, `(✓)` or `★`.',
  paths: 'In `## Paths`, give at least one repository-relative path, one per Markdown list item.',
  'advisor-inputs': 'Reserve `## Trigger`, `## Position`, `## Prior runs` and `## Operator doubt` for arbiter '
    + 'orders to keep advisors blind.',
  'advisor-phases': 'Start with `phase: scope` to check the read boundary and predict risks. '
    + 'Both `OK — scope: sufficient` and `OK — scope: insufficient; N paths named` with a `Missing:` line '
    + 'are successful. For the one continuation, use `phase: advise` with the same order id. The `continue:` '
    + `grant names that OK advisor scope run by the last segment of its \`${runLabel()}\` or \`${attachLabel()}\` path and gives `
    + 'a reason. Keep the question and options the same. '
    + 'Advise can read the original paths and the successful scope result’s `missing_paths`.\n\n'
    + 'Declare the plan’s ledger with `decisions:` in each phase that should check it. Phases have no inheritance. '
    + 'Cite real `path:line` addresses within the read boundary or ledger.',
  arbiter: 'Use the advisor body form for `## Question`, `## Options` and `## Paths`. Add '
    + '`## Position` with `option-id: rationale` on its first non-empty line using a listed id, and '
    + '`## Trigger` with exactly one of these values on one line.\n\n'
    + '- `disagreement` requires at least one prior run recommending an option different from Position.\n'
    + '- `irreversible` is for decisions that are irreversible or expensive to undo. Prior runs are optional.\n'
    + '- `operator-request` requires at least one prior run, which may agree with Position. Only this trigger '
    + 'takes a non-empty `## Operator doubt` naming what to examine.\n\n'
    + 'Under `## Prior runs`, cite completed OK advisor advise runs from this project’s runs root with intact '
    + 'results. Use one `- run-folder` item per bare folder name and list each at most once.',
  grant: 'Use only one grant label per header: `continue:`, `retry:` or `resume:`. Write `folder — reason` with a bare run '
    + 'folder other than `.` or `..` and a real reason. A spaced hyphen or a colon also works.',
  'order-identity': 'The latest recorded pass of an order owns its id in the project. Give new work a new id. Launch only one '
    + 'run per id at a time. Resending the same call and body for an in-flight run attaches without spending quota. '
    + 'A new pass for the same task requires an orchestrator grant, even if the slug changes.\n\n'
    + 'An arbitration is identified by its exact, case-sensitive arbiter order id in the project. The slug '
    + 'and task text never join it to other runs. Prior runs are evidence outside its chain. An identical '
    + 'brief attaches or returns the saved verdict. A changed brief conflicts. Give a new arbitration a new '
    + 'id, even for the same question. For a failed pass, use an offered retry or resume.',
  'grant-actions': 'For grant repair, use the latest recorded run and its outcome. '
    + 'Use the ready grant line when offered. A ready continue uses the orchestrator’s reason. '
    + 'A ready retry uses the failed pass’s recorded reason and order id. After LIMIT or UNAVAILABLE the '
    + 'ready line names a handoff. Without a run there is no ready grant.',
  continue: '`continue:` authorizes the next pass. State the next work in the body. Only the orchestrator '
    + 'grants it, naming the existing last run in the chain after a finished verdict and stopped worker. '
    + 'An order gets one continuation. Use a new id for further passes.\n\n'
    + 'After LIMIT or UNAVAILABLE, preserve the verdict and partial work, and follow the host-authorized '
    + 'handoff. That order id accepts no further grant. After quota or access returns, a new id may continue the last '
    + 'run with the identical task. A handed-off or spent advisor scope order can likewise be continued as '
    + 'identical scope under a new id. Within one advisor order, scope can only be continued as advise.',
  retry: '`retry:` starts a fresh thread with the submitted body and current settings. Keep the failed pass’s '
    + 'order id, agent and phase. Use it for the last run in the chain after a finished FAIL or CAPACITY with '
    + 'the worker stopped. A second consecutive CAPACITY bars retry. After capacity-then-silence, retry '
    + 'requires proof the next pass uses a different model.\n\n'
    + 'Resend the original arbitration brief. For advisor, resend the original order with the same question, '
    + 'options, paths and `decisions:` (the rendered task is in `task-original.md`). Advise retains its '
    + 'original scope base. A changed question needs a new scope pass.',
  resume: '`resume:` is read-only and uses the named pass’s own Codex thread. Use the same order id, agent '
    + 'and phase, and the last run in the chain after a finished non-OK verdict other than LIMIT or '
    + 'UNAVAILABLE with the worker stopped. The recorded stop facts must allow resume, and the thread must '
    + 'not have advanced.\n\n'
    + 'Write a plain body note for the record. It is saved as `resume-note.md` with surrounding blank lines '
    + 'trimmed and never read by the resumed run. It uses frozen inputs, including questions, options, paths, '
    + 'verification and ledger. Questions, Options, Paths and Verify headings in the note are refused. '
    + 'To change inputs use retry where allowed or a new order id.',
});
