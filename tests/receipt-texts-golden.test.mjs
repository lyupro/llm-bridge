/** Freezes the dispatcher and reply guard receipt wording before it moves to a shared owner, as required by OW-098 D6. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderDispatcherProtocol } from '../src/home/lib/dispatcher-protocol.mjs';
import { renderNoSelfExecution } from '../src/home/lib/no-self-execution.mjs';
import {
  liveRunReason,
  missingRunReason,
  nonexistentRunReason,
  omittedDiscoveredRunReason,
} from '../src/home/hooks/reply-verdicts.mjs';

const launchParagraph = `The first call starts the run and returns at once with \`RUN=<path> order-id=<id>\` and a
\`STARTED\` line. To get the verdict, run the identical command again. That call does not start
a second run or cost quota: it attaches to the run already in flight, prints
\`ATTACH=<path> order-id=<id> started=<time>\`, blocks until the verdict exists and prints it.
Give the attaching call \`timeout: 1800000\` (30 minutes). A real run takes 20-25 minutes,
which is normal, not a hang. If the ceiling kills it, run the identical command again:
it attaches to the same run and keeps waiting.`;

const handbackParagraph = `**Your response = the exact stdout of the attaching call**: the \`ATTACH=<path>\` line and the status
block below it. Do not add or remove anything: no preamble, explanations, or retelling of the diff.
The report is in \`report.md\`; the orchestrator will read it. Do not make commits: that is the
operator's decision. The \`STARTED\` output of the first call is not a result and is never the response.
When the first call prints no \`RUN=\` line — a runner refusal or an \`UNAVAILABLE\` block, with no run
folder created — there is nothing to attach to: that output, verbatim, is the whole response, and
the identical command is not run again.`;

for (const agent of ['codex-build', 'codex-scout']) {
  test(`${agent}: the dispatcher protocol preserves the receipt paragraphs verbatim`, () => {
    const paragraphs = renderDispatcherProtocol(agent).split('\n\n');
    assert.ok(paragraphs.includes(launchParagraph), 'the launch paragraph changed');
    assert.ok(paragraphs.includes(handbackParagraph), 'the handback paragraph changed');
  });
}

test('the no-self-execution bullet preserves the receipt wording verbatim', () => {
  assert.ok(renderNoSelfExecution().split('\n').includes(
    '- If the command is missing, is refused, does not start, exits without `RUN=`/`ATTACH=`, or the run fails to begin for any reason, immediately return `FAIL — could not start the Codex run: <reason>` and stop. Never reach for the runner file by path, an interpreter, or another shell to get around it.',
  ));
});

test('the reply guard preserves the receipt diagnostics verbatim', () => {
  assert.equal(nonexistentRunReason,
    'Contract violated: the response has no RUN= or ATTACH= line with an existing run folder, so ' +
    'delegation to Codex is not confirmed. Run llm-bridge run and return its stdout ' +
    'verbatim — the ATTACH=<path> line and the status block below it. If no run occurred, ' +
    'report the runner status: your own analysis instead of Codex is prohibited in all outcomes.');
  assert.equal(missingRunReason,
    'Contract violated: the response has no RUN= or ATTACH= line, so delegation to Codex is not ' +
    'confirmed. Run llm-bridge run and return its stdout verbatim. If the runner refused before ' +
    'creating a folder, return that refusal exactly as printed.');
  assert.equal(liveRunReason,
    'Contract violated: status.json says state=running and the process is alive — the run is ' +
    'not finished, but you are already responding. The STARTED output of the starting call ' +
    'is not a result. Repeat the identical llm-bridge run command, same task file, with ' +
    'timeout 1800000: it attaches to this same run, costs no quota, and prints the verdict.');
  assert.equal(omittedDiscoveredRunReason({ status: 'FAIL' }, { state: 'finished', status: 'OK' }, '/runs/example'),
    'Contract violated: the response omitted RUN=/runs/example; status.json says ' +
    'state=finished, status=OK, and meta.json says status=FAIL. Return the runner stdout verbatim.');
});

test('the protocol, reply guard, and no-self-execution prompt use the receipt owner spellings', () => {
  for (const file of [
    '../src/home/lib/dispatcher-protocol.mjs',
    '../src/home/hooks/reply-verdicts.mjs',
    '../src/home/lib/no-self-execution.mjs',
  ]) {
    const codeLines = readFileSync(new URL(file, import.meta.url), 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*(?:\s|\/|$))/.test(line));
    assert.doesNotMatch(codeLines.join('\n'), /RUN=|ATTACH=|STARTED| order-id=|started=/, file);
  }
});
