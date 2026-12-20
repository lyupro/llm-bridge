/** Verifies OW-143 D2 at verdict publication, including every companion fallback. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { collect, prepareVerdict, publishVerdict } from '../../src/home/lib/write-meta.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { makeRun } from './test-fixtures.mjs';

const agent = 'codex-arbiter';
const tag = 'ARBITER_PROBE_0123456789abcdef';
const secondTag = 'ARBITER_PROBE_fedcba9876543210';
const output = '```\n' + '😀'.repeat(1100);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function fixture(t, { probes = true } = {}) {
  const repo = makeTempTree('probe-verdict-repo-');
  const result = {
    recommendation: { option_ids: ['a'], text: 'Use A.', mix_rationale: '' },
    rejected: [], residual_gaps: [{ option_id: 'a', gap: 'Documentation' }],
    strongest_counterargument: 'The rollout takes time.',
    pre_mortem: [{ scenario: 'The rollout stalls.', early_check: 'Read logs.' }],
    prior_advice_review: [], checks: [],
    probes: probes ? [
      { probe_tag: tag, purpose: 'Check the first condition', finding: 'Résultat.\r\n## Not a heading `raw` <b>' },
      { probe_tag: secondTag, purpose: 'Check the second condition', finding: 'x'.repeat(398) + '😀'.repeat(200) },
    ] : [],
  };
  const events = [secondTag, tag].map((probeTag, index) => ({
    type: 'item.completed', item: {
      id: `item_${index}`, type: 'command_execution', command: `echo ${probeTag}`,
      status: index === 0 ? 'failed' : 'completed', exit_code: index === 0 ? 2 : 0,
      aggregated_output: index === 0 ? 'Unavailable.' : output,
    },
  }));
  const runDir = makeRun({
    status: { agent, repo, state: 'running', source_revision: null, stdio_drained: true,
      stop: { arrivals: { lines: events.length } } },
    result, events,
  });
  t.after(() => { removeTempTree(runDir); removeTempTree(repo); });
  const task = {
    trigger: 'irreversible', question: 'Which option?', paths: [],
    options: [{ id: 'a', description: 'Use A' }],
    position: { option: 'a', rationale: 'Preserve the current behavior.' },
  };
  fs.writeFileSync(path.join(runDir, 'arbiter-input.json'), JSON.stringify({ version: 1, task, evidence: [] }), 'utf8');
  return { runDir, report: path.join(runDir, 'report.md'), raw: path.join(runDir, 'probes.md') };
}

test('one verdict attests both files and replay preserves their bytes and metadata', async (t) => {
  const { runDir, report, raw } = fixture(t);
  const rename = t.mock.method(fs, 'renameSync');
  const first = await collect(runDir, agent, 0);
  const bytes = fs.readFileSync(report);
  const probes = fs.readFileSync(raw);
  assert.equal(first.meta.status, 'OK', first.meta.reason);
  assert.equal(first.meta.report_sha256, digest(bytes));
  assert.equal(first.meta.probes_sha256, digest(probes));
  assert.equal(Object.hasOwn(first.meta, 'probes_unavailable'), false);
  assert.deepEqual(rename.mock.calls.map(({ arguments: [, target] }) => path.basename(target)),
    ['probes.md', 'report.md', 'meta.json', 'status.json']);
  const section = bytes.toString('utf8').split('## Probes\n\n')[1];
  assert.equal(section, `Raw probes: \`probes.md\` in the run folder, SHA-256 ${first.meta.probes_sha256}. ` +
    'Export places it beside the report as `<report name>.probes.md`.\n\n' +
    `- \`${tag}\` — \`\`Résultat. ## Not a heading \`raw\` <b>\`\`; status \`completed\`, exit code 0, output truncated.\n` +
    `- \`${secondTag}\` — \`${'x'.repeat(398)}…\`; status \`failed\`, exit code 2.\n`);
  const rawText = probes.toString('utf8');
  assert.ok(rawText.startsWith(`# Arbiter probes for \`${path.basename(runDir)}\`\n\n### Probe \`${tag}\`\n`));
  assert.ok(rawText.includes('> Résultat.\n> ## Not a heading `raw` <b>\n'));
  assert.ok(rawText.includes(`Output excerpt (4404 bytes in full, truncated):\n\n\`\`\`\`\n\`\`\`\n${'😀'.repeat(1023)}\n\`\`\`\`\n`));

  const replay = await collect(runDir, agent, 0);
  assert.equal(rename.mock.callCount(), 4);
  assert.deepEqual(replay, first);
  assert.deepEqual(fs.readFileSync(report), bytes);
  assert.deepEqual(fs.readFileSync(raw), probes);
});

test('an arbiter without probes publishes the original report with no companion metadata', async (t) => {
  const { runDir, report, raw } = fixture(t, { probes: false });
  const { meta } = await collect(runDir, agent, 0);
  assert.equal(meta.status, 'OK', meta.reason);
  assert.equal(meta.report_sha256, digest(fs.readFileSync(report)));
  assert.equal(fs.readFileSync(report, 'utf8').split('## Probes\n')[1], '\nNo probes were run.\n');
  assert.equal(Object.hasOwn(meta, 'probes_sha256'), false);
  assert.equal(Object.hasOwn(meta, 'probes_unavailable'), false);
  assert.equal(fs.existsSync(raw), false);
});

for (const stage of ['render', 'write', 'verification']) {
  test(`companion ${stage} failure keeps the OK verdict and both raw blocks inline`, async (t) => {
    const { runDir, report, raw } = fixture(t);
    const prepared = await prepareVerdict(runDir, agent, 0, {});
    assert.equal(prepared.status, 'OK', prepared.reason);
    if (stage === 'render') {
      const from = Buffer.from;
      t.mock.method(Buffer, 'from', (value, ...args) => {
        // OW-143 D2 must fall back when the raw Markdown cannot be serialized as UTF-8.
        if (typeof value === 'string' && value.startsWith('# Arbiter probes for ')) throw new Error('injected render failure');
        return from.call(Buffer, value, ...args);
      });
    } else if (stage === 'write') {
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (source, target) => {
        if (target === raw) throw new Error('injected write failure');
        return rename(source, target);
      });
    } else {
      const read = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', (file, ...args) =>
        file === raw ? Buffer.from('different bytes', 'utf8') : read(file, ...args));
    }
    const { meta } = publishVerdict(prepared);
    const bytes = fs.readFileSync(report);
    assert.equal(meta.status, 'OK', meta.reason);
    assert.equal(meta.report_sha256, digest(bytes));
    assert.deepEqual(meta.probes_unavailable, {
      stage, reason: stage === 'verification' ? 'bytes differ' : `injected ${stage} failure`,
    });
    assert.equal(Object.hasOwn(meta, 'probes_sha256'), false);
    const section = bytes.toString('utf8').split('## Probes\n\n')[1];
    assert.ok(section.startsWith(`The separate \`probes.md\` file was not published (${stage} failed).\n\n`));
    assert.doesNotMatch(section, /Raw probes:|SHA-256/);
    for (const [probeTag, index, finding, purpose] of [
      [tag, 1, '> Résultat.\n> ## Not a heading `raw` <b>', 'Check the first condition'],
      [secondTag, 0, `> ${'x'.repeat(398)}${'😀'.repeat(200)}`, 'Check the second condition'],
    ]) {
      assert.ok(section.includes(`### Probe \`${probeTag}\`\n\nPurpose:\n\n> ${purpose}\n\nFinding:\n\n${finding}\n`));
      assert.ok(section.includes(`Receipt: item \`item_${index}\`, event ${index},`));
      assert.ok(section.includes(`Command:\n\n\`\`\`\necho ${probeTag}\n\`\`\`\n`));
    }
    assert.ok(section.includes(`Output excerpt (4404 bytes in full, truncated):\n\n\`\`\`\`\n\`\`\`\n${'😀'.repeat(1023)}\n\`\`\`\`\n`));
    assert.ok(section.endsWith('Output excerpt (12 bytes in full):\n\n```\nUnavailable.\n```\n'));
    assert.equal(fs.existsSync(raw), stage === 'verification');
    assert.equal(fs.readdirSync(runDir).some((name) => name.endsWith('.tmp')), false);
  });
}

test('losing a probe binding after judging fails publication before either file is written', async (t) => {
  const { runDir, report, raw } = fixture(t);
  const prepared = await prepareVerdict(runDir, agent, 0, {});
  assert.equal(prepared.status, 'OK', prepared.reason);
  const file = path.join(runDir, 'events.jsonl');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(`echo ${tag}`, 'echo other'), 'utf8');
  const { meta } = publishVerdict(prepared);
  assert.equal(meta.status, 'FAIL');
  assert.equal(meta.reason, 'arbiter report render failed: could not bind probe receipts (probe-unmatched)');
  for (const key of ['report_sha256', 'probes_sha256', 'probes_unavailable']) assert.equal(Object.hasOwn(meta, key), false);
  assert.equal(fs.existsSync(report), false);
  assert.equal(fs.existsSync(raw), false);
});
