/** OW-098 D22 keeps final stop fields in memory until preparation is complete. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { answerRuleMessage } from '../../src/home/lib/answer-rules.mjs';
import { prepareVerdict, publishVerdict } from '../../src/home/lib/meta/verdict-publication.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { COMPLETED_COMMAND, makeRun } from './test-fixtures.mjs';

const probeTag = 'ARBITER_PROBE_0123456789abcdef';
const probeEvent = {
  type: 'item.completed',
  item: {
    id: 'item_1', type: 'command_execution', command: `echo ${probeTag}`,
    status: 'completed', exit_code: 0, aggregated_output: `${probeTag}\n`,
  },
};
const arbiterInput = {
  version: 1,
  task: {
    trigger: 'irreversible', question: 'Which option?', paths: [],
    options: [{ id: 'a', description: 'Use A' }],
    position: { option: 'a', rationale: 'Preserve the current behavior.' },
  },
  evidence: [],
};
const arbiterResult = {
  recommendation: { option_ids: ['a'], text: 'Use A.', mix_rationale: '' },
  rejected: [],
  residual_gaps: [{ option_id: 'a', gap: 'Documentation' }],
  strongest_counterargument: 'The rollout takes time.',
  pre_mortem: [{ scenario: 'The rollout stalls.', early_check: 'Read logs.' }],
  prior_advice_review: [],
  checks: [],
  probes: [{ probe_tag: probeTag, purpose: 'Check capture', finding: 'Output captured.' }],
};

function fixture(agent, stderr) {
  const isArbiter = agent === 'codex-arbiter';
  const runDir = makeRun({
    status: { state: 'running', repo: makeTempTree('stop-fields-repo-'), source_revision: null },
    args: ['exec', '--json'],
    events: [isArbiter ? probeEvent : COMPLETED_COMMAND],
    stderr,
    result: isArbiter ? arbiterResult : undefined,
  });
  if (isArbiter) {
    fs.writeFileSync(path.join(runDir, 'arbiter-input.json'), JSON.stringify(arbiterInput), 'utf8');
  }
  return runDir;
}

function writeStopFields(runDir, stopFields) {
  const file = path.join(runDir, 'status.json');
  const status = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...status, ...stopFields }), 'utf8');
}

function snapshot(runDir) {
  return fs.readdirSync(runDir).sort().map((name) => {
    const file = path.join(runDir, name);
    return [name, fs.statSync(file).mtimeMs, fs.readFileSync(file)];
  });
}

function verdictOf({ status, reason, rule }) {
  return { status, reason, rule };
}

function publishedMeta(runDir) {
  const { finished_at, ...meta } = JSON.parse(fs.readFileSync(path.join(runDir, 'meta.json'), 'utf8'));
  assert.ok(Number.isFinite(Date.parse(finished_at)));
  return meta;
}

const scout = 'codex-scout';
const arbiter = 'codex-arbiter';
const incomplete = answerRuleMessage(arbiter, 'arbiter-probe-capture-incomplete');
for (const [label, agent, deadline, drained, stderr, status, reason] of [
  ['deadline stop', scout, true, true, '', 'FAIL', 'run stopped on its deadline after 12345 ms'],
  ['deadline watch without stderr', scout, false, true, null, 'FAIL',
    'artifacts disagree: this run recorded a deadline watch but has no stderr.log, so a quota signal cannot be told apart from a quoted one'],
  ['complete arbiter capture', arbiter, false, true, '', 'OK', null],
  ['incomplete arbiter capture', arbiter, false, false, '', 'FAIL', `arbiter contract broken (1): ${incomplete}`],
]) {
  test(`in-memory stop fields match the disk verdict for ${label}`, async () => {
    const diskDir = fixture(agent, stderr);
    // Both names enter meta.json, and the arbiter report includes the run name.
    const memoryDir = path.join(makeTempTree('stop-fields-copy-'),
      path.basename(path.dirname(diskDir)), path.basename(diskDir));
    fs.cpSync(diskDir, memoryDir, { recursive: true });
    const stopFields = {
      stopped_on_deadline: deadline,
      elapsed_ms: 12345,
      stdio_drained: drained,
      stop: { trigger: deadline ? 'deadline' : 'exit', arrivals: { lines: 1 } },
    };
    const exit = deadline ? 1 : 0;
    const options = { measureWriteRefusal: assert.fail };
    writeStopFields(diskDir, stopFields);
    const disk = await prepareVerdict(diskDir, agent, exit, options);
    const before = snapshot(memoryDir);
    const memory = await prepareVerdict(memoryDir, agent, exit, { ...options, stopFields });

    assert.deepEqual(snapshot(memoryDir), before);
    assert.deepEqual(verdictOf(disk), { status, reason, rule: null });
    assert.deepEqual(verdictOf(memory), verdictOf(disk));

    // Step 7.4g5c2 puts the stop fields on disk before publishing the verdict and arbiter report.
    writeStopFields(memoryDir, stopFields);
    publishVerdict(disk);
    publishVerdict(memory);
    const meta = publishedMeta(memoryDir);
    assert.deepEqual(meta, publishedMeta(diskDir));
    assert.deepEqual(verdictOf({ ...meta, rule: meta.reason_rule }), { status, reason, rule: null });
    if (agent === arbiter && status === 'OK') assert.match(meta.report_sha256, /^[0-9a-f]{64}$/);
  });
}

test('in-memory stop fields match the prepared verdict for a resumed scout with a workspace-write witness', async () => {
  const at = '2026-10-16T10:00:00.000Z';
  const thread = { type: 'thread.started', thread_id: 'resume-thread' };
  const priorRun = makeRun({ status: { state: 'finished' }, events: [thread] });
  const runDir = makeRun({
    status: { state: 'running', resumed_from: path.basename(priorRun) },
    args: ['exec', 'resume', '--json', 'resume-thread'],
    events: [thread, COMPLETED_COMMAND],
    result: {
      answer: 'The configuration loader validates the settings before returning them to the caller. '
        + 'It reads the configuration file, checks that required values are present, and reports the name of any '
        + 'setting that needs to be corrected. When all values pass validation, it returns the parsed settings.',
    },
  });
  const stopFields = {
    stopped_on_deadline: false,
    elapsed_ms: 12345,
    stdio_drained: true,
    stop: {
      trigger: 'exit', arrivals: { lines: 2 },
      session: { sandbox_witness: { state: 'observed', policy: 'workspace-write', at } },
    },
  };
  const options = { measureWriteRefusal: assert.fail };
  const before = snapshot(runDir);
  const memory = await prepareVerdict(runDir, scout, 0, { ...options, stopFields });
  assert.deepEqual(snapshot(runDir), before);

  writeStopFields(runDir, stopFields);
  const disk = await prepareVerdict(runDir, scout, 0, options);
  assert.equal(disk.trailingMeta.result_ok, true);
  assert.deepEqual(verdictOf(disk), {
    status: 'FAIL',
    reason: `resume turn ran with sandbox policy "workspace-write" (session log at ${at}), not read-only; its result is not trusted`,
    rule: null,
  });
  assert.deepEqual(memory, disk);
});
