/** OW-075: one place for the next-step row of every non-OK outcome;
 * a new outcome adds a variant here, not a bullet in the rules core. */
import { TROUBLESHOOTING_CASES } from '../troubleshooting-cases.mjs';

const writeRefusalCase = TROUBLESHOOTING_CASES.find(({ id }) => id === 'T01');
const dubiousOwnershipCase = TROUBLESHOOTING_CASES.find(({ id }) => id === 'T05');
const codexHomeRootCase = TROUBLESHOOTING_CASES.find(({ id }) => id === 'T07');
const transcriptCase = TROUBLESHOOTING_CASES.find(({ id }) => id === 'T08');

const NEXT_ACTION_TEXT = Object.freeze({
  'capacity': "Action: wait or change this role's model (/llm-bridge:model), then repeat the same order once with a retry: grant; never resume: this run; a second CAPACITY for the same order goes to the next executor",
  'capacity-then-silence': 'Action: Choose another model for this role and retry once on a fresh thread, or wait and submit a new order later.',
  'limit': 'Action: the ChatGPT quota window is spent; do not retry or resume through this bridge, hand the order to the next executor; for a build, check the Worktree row first',
  'unavailable': 'Action: Codex is signed out on this host; do not retry this bridge, hand the order to the next executor and ask the operator to run codex login',
  'fail-result': 'Action: the run returned a result that did not pass; read the report and git status before deciding; a repeat of this pass needs your retry: grant, the next pass your continue: grant',
  'fail-scout-web-unmarked': "Action: the report is filled and readable; the scout answered from web searches but the questions were not marked [web-research]; an unchanged repeat fails the same way; read the report, and if the questions really are about outside sources, have the orderer mark them [web-research] and send a new order under a new order id",
  'fail-build-encoding': 'Action: the run finished but replaced existing lines with their mojibake image, named in the reason and encoding.json; the edits are kept in the worktree; do not repeat the order unchanged, a repeat starts from the corrupted text; repair the named lines (re-read the file as UTF-8) in a new pass under a continue: grant, or accept the work as it stands if that text was intended',
  'fail-build-write-refusal': 'Action: keep the partial edits in the worktree. Do not repeat the order unchanged. '
    + 'Show the operator the in-scope refused paths from meta.json and their containing folders. '
    + `Check each folder owner and ACL using llm-bridge guidance troubleshooting, case ${writeRefusalCase.id}. `
    + 'Use the administrator repair only on affected subfolders after the checks confirm the case. '
    + 'Then continue the missing work under a continue: grant',
  'fail-build-write-refusal-confirmed': 'Action: keep the partial edits in the worktree. Do not repeat the order unchanged. '
    + `The runner confirmed llm-bridge guidance troubleshooting case ${writeRefusalCase.id} for the folders marked confirmed in meta.json (write_refusal.measurement). `
    + 'Show the operator only those folders and the administrator repair from that case. Do not repair any other folders. '
    + 'Continue the missing work under a continue: grant only after the folder problem is solved',
  'fail-build-write-refusal-not-confirmed': 'Action: keep the partial edits in the worktree. Do not repeat the order unchanged. '
    + `The runner measured the refused folders and did not confirm llm-bridge guidance troubleshooting case ${writeRefusalCase.id}. The administrator repair does not apply. `
    + 'Show the operator the refused paths, the measured reasons from meta.json and the refusal lines from stderr.log. Ask how to proceed. '
    + 'Continue the missing work under a continue: grant only after the folder problem is solved',
  'fail-build-write-refusal-unmeasured': 'Action: keep the partial edits in the worktree. Do not repeat the order unchanged. '
    + 'The runner could not measure the folders (see the reason in meta.json). '
    + 'Show the operator the in-scope refused paths from meta.json and their containing folders. '
    + `Check each folder owner and ACL by hand using llm-bridge guidance troubleshooting, case ${writeRefusalCase.id}. `
    + 'Use the administrator repair only on affected subfolders after the checks confirm the case. '
    + 'Continue the missing work under a continue: grant only after the folder problem is solved',
  'fail-output-limit': "Action: the model's output limit ended the turn before an answer; do not resume this run, the same thread hits the same limit; narrow the order (fewer files, fewer questions, a shorter answer) or lower the role's effort (/llm-bridge:model), then repeat it once with a retry: grant carrying the revised task, or under a new order id",
  'fail-no-result': 'Action: the run left no usable result; read the log and git status before deciding; repeat only through a grant this reply offers or the operator approves, never take over the task yourself',
  'usage': 'Action: nothing was started and no quota was spent; fix the task file or the call as the refusal says, then call again',
  'restart-window': 'Action: nothing was started and no quota was spent; this Claude Code window has not loaded the dispatcher; ask the operator to restart the window, then repeat the same order unchanged; do not hand it to the next executor and do not do the task yourself',
  'pending': 'Action: the run is still working and nothing new was started; repeat the same call without --no-wait to wait for its verdict; never start the order again under another id',
  'pending-no-run': 'Action: no run exists for this order and --no-wait never starts one; call again without --no-wait to start it',
  'grant-decision': "Action: nothing was started and no quota was spent; the grant does not fit the run it names: read that run's outcome, then call again with the grant or new order id the refusal names; never change the task to get past it",
  'run-in-progress': 'Action: nothing was started and no quota was spent; another run holds this order or writes in this tree: wait for it (repeating the same order attaches to a run of that order), then call again; never stop it without the operator',
  'runs-root-retired': 'Action: nothing was started and no quota was spent; the runs root setting points at a retired location: show this to the operator to fix LLM_BRIDGE_RUNS_ROOT, then repeat the same order',
  'repository-detached': 'Action: nothing was started and no quota was spent; the repository is not on the branch an abandoned run expects: show this to the operator and repair the branch only with their approval, then repeat the same order',
  'git-dubious-ownership': 'Action: nothing was started and no quota was spent; Git refused the repository as dubious ownership: '
    + `show the checkout, owner and Git user to the operator and follow llm-bridge guidance troubleshooting, case ${dubiousOwnershipCase.id}; `
    + 'never change Git trust yourself and never retry around a host refusal; repeat the same order only after the operator has resolved it',
  'sandbox-dead': 'Action: nothing was started and no quota was spent; the Codex sandbox cannot start on this host: show this output to the operator, do not change the order, and hand it to the next executor if it cannot wait',
  'sandbox-setup-deferred': 'Action: nothing was started and no quota was spent. '
    + 'Wait until the time named above, or a few seconds if another check holds the lock, then repeat the same order unchanged once. '
    + 'If you get the same refusal again, show the output to the operator and hand the order to the next executor.',
  'sandbox-setup-record': 'Action: nothing was started and no quota was spent. Repeating the order will not help. '
    + 'Show the output to the operator, who can run llm-bridge doctor. Hand the order to the next executor if it cannot wait.',
  'codex-home-root': 'Action: nothing was started and no quota was spent. The repository is the Codex home, where the Codex Windows sandbox refuses writes on this release. '
    + `Use a separate working copy outside the Codex home or make the edit by hand. Follow llm-bridge guidance troubleshooting, case ${codexHomeRootCase.id}.`,
  'advisor-scope-result': 'Action: nothing was started and no quota was spent; the scope run named in continue: has no usable result: repeat that scope with retry: or under a new order id, then call advise again',
  'runner-fault': 'Action: the runner failed before the work started; show this output to the operator and hand the order to the next executor; do not repeat it unchanged',
  'readiness-unconfirmed': 'Action: check codex --version for up to about 2 minutes; when it answers, repeat the same order exactly once; otherwise, or on the same refusal again, hand the order to the next executor and name that in the summary',
  'availability-unconfirmed': 'Action: show this output to the operator (codex --version, and codex login if authorization is rejected); do not treat it as signed out and do not change the order',
  'dispatcher-transcript-unreadable': 'Action: nothing was started and no quota was spent; the host wrote the dispatcher transcript in a shape the gate cannot read: '
    + 'do not repeat the order unchanged and do not do the task yourself; show this output to the operator and run llm-bridge doctor, '
    + `then follow llm-bridge guidance troubleshooting, case ${transcriptCase.id}`,
});

export const NEXT_ACTION_VARIANTS = Object.freeze(Object.keys(NEXT_ACTION_TEXT));

// OW-143 D3 puts the guidance where the orchestrator needs to write a grant or replacement order.
const ORDER_NEXT_REFERENCE = ' (llm-bridge guidance order-next)';
const ORDER_NEXT_VARIANTS = new Set([
  'capacity',
  'capacity-then-silence',
  'fail-result',
  'fail-scout-web-unmarked',
  'fail-build-encoding',
  'fail-build-write-refusal',
  'fail-build-write-refusal-confirmed',
  'fail-build-write-refusal-not-confirmed',
  'fail-build-write-refusal-unmeasured',
  'fail-output-limit',
  'fail-no-result',
  'grant-decision',
  'advisor-scope-result',
]);

for (const variant of ORDER_NEXT_VARIANTS) {
  if (!Object.hasOwn(NEXT_ACTION_TEXT, variant)) {
    throw new Error(`unknown order-next reference variant: ${variant}`);
  }
}

export const DIAGNOSTICS = Object.freeze({
  // Plan_86 D3 keeps the T07 refusal body and its action in the diagnostic registry.
  'codex-home-root-refusal': Object.freeze({
    data: Object.freeze(['repoRoot', 'codexHome', 'versionLine']),
    category: 'next-action',
    message: ({ repoRoot, codexHome, versionLine }) =>
      `Resolved repository root: ${repoRoot}\nResolved Codex home: ${codexHome}\n`
      + `Observed Codex release: ${versionLine}\nThe build never started and quota was not spent.`,
  }),
  'next-action': Object.freeze({
    data: Object.freeze(['variant']),
    category: 'next-action',
    message: ({ variant }) => {
      if (typeof variant === 'string' && Object.hasOwn(NEXT_ACTION_TEXT, variant)) {
        const row = NEXT_ACTION_TEXT[variant];
        return ORDER_NEXT_VARIANTS.has(variant) ? row + ORDER_NEXT_REFERENCE : row;
      }
      throw new Error(`unknown next-action variant: ${variant}`);
    },
  }),
});
