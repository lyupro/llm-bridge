/** OW-075: next-step rows have one registry owner and CAPACITY keeps its public bytes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { capacityReply } from '../../src/home/lib/meta/reply.mjs';

const variants = [
  ['pending', 'the run is still working and nothing new was started; repeat the same call without --no-wait to wait for its verdict; never start the order again under another id'],
  ['pending-no-run', 'no run exists for this order and --no-wait never starts one; call again without --no-wait to start it'],
  ['capacity', "wait or change this role's model (/llm-bridge:model), then repeat the same order once with a retry: grant; never resume: this run; a second CAPACITY for the same order goes to the next executor (llm-bridge guidance order-next)"],
  ['capacity-then-silence', 'Choose another model for this role and retry once on a fresh thread, or wait and submit a new order later. (llm-bridge guidance order-next)'],
  ['limit', 'the ChatGPT quota window is spent; do not retry or resume through this bridge, hand the order to the next executor; for a build, check the Worktree row first'],
  ['unavailable', 'Codex is signed out on this host; do not retry this bridge, hand the order to the next executor and ask the operator to run codex login'],
  ['fail-result', 'the run returned a result that did not pass; read the report and git status before deciding; a repeat of this pass needs your retry: grant, the next pass your continue: grant (llm-bridge guidance order-next)'],
  ['fail-scout-web-unmarked', "the report is filled and readable; the scout answered from web searches but the questions were not marked [web-research]; an unchanged repeat fails the same way; read the report, and if the questions really are about outside sources, have the orderer mark them [web-research] and send a new order under a new order id (llm-bridge guidance order-next)"],
  ['fail-build-encoding', 'the run finished but replaced existing lines with their mojibake image, named in the reason and encoding.json; the edits are kept in the worktree; do not repeat the order unchanged, a repeat starts from the corrupted text; repair the named lines (re-read the file as UTF-8) in a new pass under a continue: grant, or accept the work as it stands if that text was intended (llm-bridge guidance order-next)'],
  ['fail-build-write-refusal', 'keep the partial edits in the worktree. Do not repeat the order unchanged. '
    + 'Show the operator the in-scope refused paths from meta.json and their containing folders. '
    + 'Check each folder owner and ACL using llm-bridge guidance troubleshooting, case T01. '
    + 'Use the administrator repair only on affected subfolders after the checks confirm the case. '
    + 'Then continue the missing work under a continue: grant (llm-bridge guidance order-next)'],
  ['fail-build-write-refusal-confirmed', 'keep the partial edits in the worktree. Do not repeat the order unchanged. '
    + 'The runner confirmed llm-bridge guidance troubleshooting case T01 for the folders marked confirmed in meta.json (write_refusal.measurement). '
    + 'Show the operator only those folders and the administrator repair from that case. Do not repair any other folders. '
    + 'Continue the missing work under a continue: grant only after the folder problem is solved (llm-bridge guidance order-next)'],
  ['fail-build-write-refusal-not-confirmed', 'keep the partial edits in the worktree. Do not repeat the order unchanged. '
    + 'The runner measured the refused folders and did not confirm llm-bridge guidance troubleshooting case T01. The administrator repair does not apply. '
    + 'Show the operator the refused paths, the measured reasons from meta.json and the refusal lines from stderr.log. Ask how to proceed. '
    + 'Continue the missing work under a continue: grant only after the folder problem is solved (llm-bridge guidance order-next)'],
  ['fail-build-write-refusal-unmeasured', 'keep the partial edits in the worktree. Do not repeat the order unchanged. '
    + 'The runner could not measure the folders (see the reason in meta.json). '
    + 'Show the operator the in-scope refused paths from meta.json and their containing folders. '
    + 'Check each folder owner and ACL by hand using llm-bridge guidance troubleshooting, case T01. '
    + 'Use the administrator repair only on affected subfolders after the checks confirm the case. '
    + 'Continue the missing work under a continue: grant only after the folder problem is solved (llm-bridge guidance order-next)'],
  ['fail-output-limit', "the model's output limit ended the turn before an answer; do not resume this run, the same thread hits the same limit; narrow the order (fewer files, fewer questions, a shorter answer) or lower the role's effort (/llm-bridge:model), then repeat it once with a retry: grant carrying the revised task, or under a new order id (llm-bridge guidance order-next)"],
  ['fail-no-result', 'the run left no usable result; read the log and git status before deciding; repeat only through a grant this reply offers or the operator approves, never take over the task yourself (llm-bridge guidance order-next)'],
  ['usage', 'nothing was started and no quota was spent; fix the task file or the call as the refusal says, then call again'],
  ['restart-window', 'nothing was started and no quota was spent; this Claude Code window has not loaded the dispatcher; ask the operator to restart the window, then repeat the same order unchanged; do not hand it to the next executor and do not do the task yourself'],
  ['grant-decision', "nothing was started and no quota was spent; the grant does not fit the run it names: read that run's outcome, then call again with the grant or new order id the refusal names; never change the task to get past it (llm-bridge guidance order-next)"],
  ['run-in-progress', 'nothing was started and no quota was spent; another run holds this order or writes in this tree: wait for it (repeating the same order attaches to a run of that order), then call again; never stop it without the operator'],
  ['runs-root-retired', 'nothing was started and no quota was spent; the runs root setting points at a retired location: show this to the operator to fix LLM_BRIDGE_RUNS_ROOT, then repeat the same order'],
  ['repository-detached', 'nothing was started and no quota was spent; the repository is not on the branch an abandoned run expects: show this to the operator and repair the branch only with their approval, then repeat the same order'],
  ['sandbox-dead', 'nothing was started and no quota was spent; the Codex sandbox cannot start on this host: show this output to the operator, do not change the order, and hand it to the next executor if it cannot wait'],
  ['sandbox-setup-deferred', 'nothing was started and no quota was spent. '
    + 'Wait until the time named above, or a few seconds if another check holds the lock, then repeat the same order unchanged once. '
    + 'If you get the same refusal again, show the output to the operator and hand the order to the next executor.'],
  ['sandbox-setup-record', 'nothing was started and no quota was spent. Repeating the order will not help. '
    + 'Show the output to the operator, who can run llm-bridge doctor. Hand the order to the next executor if it cannot wait.'],
  ['codex-home-root', 'nothing was started and no quota was spent. The repository is the Codex home, where the Codex Windows sandbox refuses writes on this release. '
    + 'Use a separate working copy outside the Codex home or make the edit by hand. Follow llm-bridge guidance troubleshooting, case T07.'],
  ['advisor-scope-result', 'nothing was started and no quota was spent; the scope run named in continue: has no usable result: repeat that scope with retry: or under a new order id, then call advise again (llm-bridge guidance order-next)'],
  ['runner-fault', 'the runner failed before the work started; show this output to the operator and hand the order to the next executor; do not repeat it unchanged'],
  ['readiness-unconfirmed', 'check codex --version for up to about 2 minutes; when it answers, repeat the same order exactly once; otherwise, or on the same refusal again, hand the order to the next executor and name that in the summary'],
  ['availability-unconfirmed', 'show this output to the operator (codex --version, and codex login if authorization is rejected); do not treat it as signed out and do not change the order'],
  ['dispatcher-transcript-unreadable', 'nothing was started and no quota was spent; the host wrote the dispatcher transcript in a shape the gate cannot read: '
    + 'do not repeat the order unchanged and do not do the task yourself; show this output to the operator and run llm-bridge doctor, '
    + 'then follow llm-bridge guidance troubleshooting, case T08'],
];

for (const [variant, text] of variants) {
  test(`next-action ${variant} renders its exact single non-empty Action row`, () => {
    const row = orderDiagnosticMessage('next-action', { variant });
    assert.equal(row, `Action: ${text}`);
    assert.match(row, /^Action: \S/);
    assert.doesNotMatch(row, /[\r\n]/);
  });
}

test('next-action rejects absent and unknown variants without inherited property fallbacks', () => {
  for (const variant of [undefined, null, '', 'unknown', 'toString', '__proto__']) {
    assert.throws(() => orderDiagnosticMessage('next-action', { variant }), {
      message: `unknown next-action variant: ${variant}`,
    });
  }
  assert.throws(() => orderDiagnosticMessage('next-action'), {
    message: 'unknown next-action variant: undefined',
  });
});

test('capacityReply prints exactly the capacity next-action row', () => {
  const rows = capacityReply({ agent: 'codex-scout', runDir: 'C:/runs/capacity' }, { reason: 'at capacity' });
  assert.deepEqual(rows.filter((row) => row.startsWith('Action: ')), [
    orderDiagnosticMessage('next-action', { variant: 'capacity' }),
  ]);
});
