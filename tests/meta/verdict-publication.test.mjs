/** OW-098 D22 keeps slow verdict preparation outside the gate and terminal writes inside it. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { acquireAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { collect, prepareVerdict, publishVerdict, renderReply } from '../../src/home/lib/write-meta.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { buildResult, COMPLETED_COMMAND, makeRun } from './test-fixtures.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const otherRunId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const at = '2026-12-05T19:35:00.000Z';
const scout = 'codex-scout';
const build = 'codex-build';
const arbiter = 'codex-arbiter';
const kernelTests = { skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false };
const measurement = {
  raw: { status: 'not-measured', reason: 'timeout' },
  classification: { level: 'not-measured', reason: 'timeout', folders: [] },
};
const options = { measureWriteRefusal: async () => measurement };

function scoutRun(status = { state: 'running' }) {
  return makeRun({
    status,
    result: {
      answer: 'The configuration loader validates the settings before returning them to the caller. '
        + 'It reads the configuration file, checks that required values are present, and reports the name of any '
        + 'setting that needs to be corrected. When all values pass validation, it returns the parsed settings.',
    },
    events: [COMPLETED_COMMAND],
  });
}

function refusedRun() {
  const file = 'C:\\repo\\src\\blocked.mjs';
  return makeRun({
    status: { state: 'running', repo: 'C:\\repo' },
    stderr: `Failed to write file ${file}\n`,
    scope: 'src/**',
    schema: { required: ['outcome'] },
    result: buildResult([], { outcome: 'fail', verify_passed: false }),
    events: [COMPLETED_COMMAND, {
      type: 'item.completed',
      item: { id: 'item_2', type: 'file_change', changes: [{ path: file, kind: 'update' }], status: 'failed' },
    }],
  });
}

function arbiterRun() {
  const repo = makeTempTree('verdict-repo-');
  const runDir = makeRun({
    status: {
      state: 'running', repo, source_revision: null, stdio_drained: true, stop: { arrivals: { lines: 1 } },
    },
    result: {
      recommendation: { option_ids: ['a'], text: 'Use A.', mix_rationale: '' },
      rejected: [],
      residual_gaps: [{ option_id: 'a', gap: 'Documentation' }],
      strongest_counterargument: 'The rollout takes time.',
      pre_mortem: [{ scenario: 'The rollout stalls.', early_check: 'Read logs.' }],
      prior_advice_review: [],
      checks: [],
      probes: [],
    },
    events: [COMPLETED_COMMAND],
  });
  fs.writeFileSync(path.join(runDir, 'arbiter-input.json'), JSON.stringify({
    version: 1,
    task: {
      trigger: 'irreversible', question: 'Which option?', paths: [],
      options: [{ id: 'a', description: 'Use A' }],
      position: { option: 'a', rationale: 'Preserve the current behavior.' },
    },
    evidence: [],
  }), 'utf8');
  return runDir;
}

function snapshot(runDir) {
  return fs.readdirSync(runDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const { size, mtimeMs } = fs.statSync(file);
      return [path.relative(runDir, file), size, mtimeMs];
    })
    .sort(([left], [right]) => left.localeCompare(right));
}

function copyRun(source, name = 'run') {
  const runDir = path.join(makeTempTree('verdict-copy-'), 'project', name);
  fs.cpSync(source, runDir, { recursive: true });
  return runDir;
}

function markRun(source) {
  const runDir = copyRun(source, '2026-12-05_193500.rid1_verdict');
  publishRunId(runDir, runId);
  return runDir;
}

function assertClosed(runDir, meta) {
  const status = JSON.parse(fs.readFileSync(path.join(runDir, 'status.json'), 'utf8'));
  assert.equal(status.state, 'finished');
  assert.equal(status.status, meta.status);
  assert.equal(status.finished_at, meta.finished_at);
}

test('preparing an OK arbiter leaves every file untouched and creates no report', async () => {
  const runDir = arbiterRun();
  const before = snapshot(runDir);
  const prepared = await prepareVerdict(runDir, arbiter, 0, options);
  assert.equal(prepared.status, 'OK', prepared.reason);
  assert.ok(Object.isFrozen(prepared));
  assert.deepEqual(snapshot(runDir), before);
  assert.equal(fs.existsSync(path.join(runDir, 'report.md')), false);
});

test('preparing a refused build awaits measurement without writing', async () => {
  const runDir = refusedRun();
  const before = snapshot(runDir);
  let finishMeasurement;
  const pendingMeasurement = new Promise((resolve) => { finishMeasurement = resolve; });
  let started = false;
  let finished = false;
  const preparation = prepareVerdict(runDir, build, 1, {
    measureWriteRefusal: () => {
      started = true;
      return pendingMeasurement;
    },
  }).then((prepared) => {
    finished = true;
    return prepared;
  });

  try {
    await setImmediate();
    assert.equal(started, true);
    assert.equal(finished, false);
    assert.deepEqual(snapshot(runDir), before);
  } finally {
    finishMeasurement(measurement);
  }
  const prepared = await preparation;
  assert.deepEqual(snapshot(runDir), before);
  const { meta } = publishVerdict(prepared);
  assert.equal(meta.status, 'FAIL');
  assert.equal(meta.reason_rule, 'build-scope-write-refused');
  assert.deepEqual(meta.write_refusal.measurement, measurement);
});

for (const [label, fixture, agent, exit, expectedStatus, blockReport] of [
  ['OK scout', scoutRun, scout, 0, 'OK', false],
  ['refused build', refusedRun, build, 1, 'FAIL', false],
  ['OK arbiter', arbiterRun, arbiter, 0, 'OK', false],
  ['arbiter with a blocked report', arbiterRun, arbiter, 0, 'FAIL', true],
]) {
  test(`gate-free publication matches collect for ${label}`, async (t) => {
    const source = fixture();
    const runDir = copyRun(source);
    const collectedDir = copyRun(source);
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at) });
    if (blockReport) {
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (path.basename(to) === 'report.md') throw new Error('test report replacement refused');
        return rename(from, to);
      });
    }

    const prepared = await prepareVerdict(runDir, agent, exit, options);
    if (blockReport) assert.equal(prepared.status, 'OK', prepared.reason);
    const { meta, reply } = publishVerdict(prepared);
    const collected = await collect(collectedDir, agent, exit, options);
    assert.equal(meta.status, expectedStatus, meta.reason);
    assert.equal(meta.finished_at, at);
    assert.deepEqual(
      fs.readFileSync(path.join(runDir, 'meta.json')),
      fs.readFileSync(path.join(collectedDir, 'meta.json')),
    );
    assert.equal(reply.replaceAll(runDir, collectedDir), collected.reply);
    assertClosed(runDir, meta);

    const report = path.join(runDir, 'report.md');
    if (blockReport) {
      assert.match(meta.reason, /^arbiter report write failed:/);
      assert.equal(meta.reason_rule, null);
      assert.equal(Object.hasOwn(meta, 'report_sha256'), false);
      assert.equal(fs.existsSync(report), false);
    } else if (agent === arbiter) {
      const bytes = fs.readFileSync(report);
      assert.deepEqual(bytes, fs.readFileSync(path.join(collectedDir, 'report.md')));
      assert.equal(meta.report_sha256, createHash('sha256').update(bytes).digest('hex'));
      assert.equal(Object.hasOwn(meta, 'answer_sha256'), false);
    }
  });
}

function assertRefused(prepared, gate, reason) {
  const { runDir } = prepared;
  const before = snapshot(runDir);
  const status = fs.readFileSync(path.join(runDir, 'status.json'));
  assert.throws(() => publishVerdict(prepared, { gate }), { code: 'EATTEMPTGATE', message: reason });
  assert.deepEqual(snapshot(runDir), before);
  assert.deepEqual(fs.readFileSync(path.join(runDir, 'status.json')), status);
  assert.equal(fs.existsSync(path.join(runDir, 'meta.json')), false);
  assert.equal(fs.existsSync(path.join(runDir, 'report.md')), false);
}

test('publication refuses a gate that is not held before writing any artifact', async () => {
  const runDir = arbiterRun();
  const prepared = await prepareVerdict(runDir, arbiter, 0, options);
  assert.equal(prepared.status, 'OK', prepared.reason);
  assertRefused(prepared, { gated: false }, /a held attempt gate is required/);
});

for (const [label, reason] of [
  ['folder', /gate directory does not match/],
  ['run ID', /gate run ID does not match/],
]) {
  test(`publication refuses a gate held for another ${label} before writing any artifact`, kernelTests, async () => {
    const runDir = markRun(arbiterRun());
    const prepared = await prepareVerdict(runDir, arbiter, 0, options);
    assert.equal(prepared.status, 'OK', prepared.reason);

    const gateDir = label === 'folder' ? copyRun(runDir, path.basename(runDir)) : runDir;
    const gate = await acquireAttemptGate({ runDir: gateDir, runId: label === 'folder' ? runId : otherRunId, role: 'worker' });
    try {
      assert.equal(gate.gated, true);
      assertRefused(prepared, gate, reason);
    } finally {
      await gate.release?.();
    }
  });
}

test('a held gate allows report, meta and finished status to be published in order', kernelTests, async (t) => {
  const runDir = markRun(arbiterRun());
  const prepared = await prepareVerdict(runDir, arbiter, 0, options);
  const gate = await acquireAttemptGate({ runDir, runId, role: 'worker' });
  try {
    assert.equal(gate.gated, true);
    const rename = fs.renameSync;
    const writes = [];
    t.mock.method(fs, 'renameSync', (from, to) => {
      rename(from, to);
      writes.push(path.basename(to));
    });
    const { meta } = publishVerdict(prepared, { gate });
    assert.equal(meta.status, 'OK', meta.reason);
    assert.deepEqual(writes, ['report.md', 'meta.json', 'status.json']);
    assertClosed(runDir, meta);
  } finally {
    await gate.release?.();
  }
});

const cli = fileURLToPath(new URL('../../src/home/lib/write-meta.mjs', import.meta.url));

for (const [label, reason] of [
  ['marked', /marked/],
  ['inconsistent', /integrity.*conflict/],
]) {
  test(`the direct collector refuses the ${label} attempt without writing`, () => {
    const runDir = markRun(scoutRun({ state: 'running', settlement_generation: 1 }));
    if (label === 'marked') {
      fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes({
        version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g5b',
        agent: scout, registeredAt: at, requestedModel: 'test-model', requestedModelSource: 'family',
        repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
      }));
    }
    const before = snapshot(runDir);
    const child = spawnSync(process.execPath, [cli, runDir, scout, '0'], { encoding: 'utf8' });
    assert.ifError(child.error);
    assert.equal(child.status, EXIT.FAIL, child.stderr);
    assert.equal(child.stdout, '');
    assert.match(child.stderr, reason);
    assert.equal(child.stderr.trimEnd().split(/\r?\n/).length, 1);
    assert.deepEqual(snapshot(runDir), before);
    assert.equal(fs.existsSync(path.join(runDir, 'meta.json')), false);
  });
}

test('the direct collector publishes and prints the reply for an unmarked attempt', () => {
  const runDir = scoutRun();
  const child = spawnSync(process.execPath, [cli, runDir, scout, '0'], { encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.status, EXIT.OK, child.stderr);
  assert.equal(child.stderr, '');
  const meta = JSON.parse(fs.readFileSync(path.join(runDir, 'meta.json'), 'utf8'));
  assert.equal(meta.status, 'OK', meta.reason);
  assert.equal(child.stdout, `${renderReply(runDir, scout, meta)}\n`);
  assertClosed(runDir, meta);
});
