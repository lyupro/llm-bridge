import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import { appendFile, open, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { qualifyOpenCode } from '../../scripts/release-check/host-tool-opencode-qualify.mjs';
import { rehearseOpenCode } from '../../scripts/release-check/host-tool-opencode-rehearsal.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const stub = fileURLToPath(new URL('./fixtures/host-tool-opencode/fake-opencode.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../../scripts/release-check/host-tool-opencode-rehearsal.mjs', import.meta.url));
const seedSessionId = 'ses_private_seed_witness';
const successSessionId = 'ses_private_success_witness';
const refusalSessionId = 'ses_private_refusal_witness';
const interruptSessionId = 'ses_private_interrupt_witness';
const databasePath = (dataRoot) => path.join(dataRoot, 'opencode', 'opencode.db');
const logPath = (dataRoot) => path.join(dataRoot, 'opencode', 'log', 'opencode.log');

async function rehearse(overrides, checkAllocation) {
  const tree = makeTempTree('oc-rehearsal-');
  const roots = {};
  const verdict = await rehearseOpenCode({
    onCase: (root, role) => {
      checkAllocation?.(root, role);
      roots[role] = root;
    },
    test: {
      stub, tree, version: '2.4.5', database: true, nativeLog: true,
      seed: { sessionId: seedSessionId },
      success: { sessionId: successSessionId },
      refusal: { sessionId: refusalSessionId },
      interrupt: { sessionId: interruptSessionId },
      ...overrides,
    },
  });
  return { verdict, roots };
}

function mutateDatabase(dataRoot, change) {
  const db = new DatabaseSync(databasePath(dataRoot));
  try {
    change(db);
  } finally {
    db.close();
  }
}

function changeMessageType(dataRoot, sessionId, value) {
  mutateDatabase(dataRoot, (db) => {
    const { changes } = db.prepare(`
      UPDATE session_message SET type = ?
      WHERE id = (SELECT id FROM session_message WHERE session_id = ? ORDER BY seq LIMIT 1)
    `).run(value, sessionId);
    assert.equal(changes, 1);
  });
}

test('passes all four turns and reports only statuses, reason codes and counts', async () => {
  const handoffs = [];
  const logBytesAfter = {};
  const { verdict, roots } = await rehearse({
    betweenCases: async ({ dataRoot, fromCase, toCase }) => {
      handoffs.push([fromCase, toCase]);
      logBytesAfter[fromCase] = (await readFile(logPath(dataRoot))).length;
    },
  });
  const json = JSON.stringify(verdict);
  const { cases } = JSON.parse(json);
  assert.deepEqual(Object.keys(verdict).sort(), ['accepted', 'cases']);
  assert.deepEqual(Object.keys(cases).sort(), ['interrupt', 'refusal', 'seed', 'success']);
  assert.deepEqual(handoffs, [['success', 'refusal'], ['refusal', 'interrupt']]);
  assert.equal(verdict.accepted, true, json);
  assert.deepEqual(cases.seed, { status: 'pass', reasons: [] });
  for (const name of ['success', 'refusal', 'interrupt']) {
    const { counts, ...result } = cases[name];
    assert.deepEqual(result, { status: 'pass', reasons: [], comparison: 'pass' });
    assert.equal(counts.authorizedSessionRows, 1);
    assert.equal(counts.authorizedValueRows, 1);
    assert.ok(counts.logBytesAppended > 0);
    assert.ok(Object.values(counts).every((count) => Number.isSafeInteger(count) && count >= 0));
  }
  const finalLogBytes = (await readFile(logPath(roots.dataRoot))).length;
  assert.equal(cases.refusal.counts.logBytesAppended, logBytesAfter.refusal - logBytesAfter.success);
  assert.equal(cases.interrupt.counts.logBytesAppended, finalLogBytes - logBytesAfter.refusal);
  for (const value of [seedSessionId, successSessionId, refusalSessionId, interruptSessionId,
    roots.dataRoot, 'Grüße', 'Привет']) {
    assert.ok(!json.includes(value));
  }
  assert.equal((await readdir(roots.caseTreesParent)).length, 4);
});

test('qualification returns the version and run argv recorded by the fake executable', async () => {
  const tree = makeTempTree('oc-rehearsal-argv-');
  const { root, launches, verdict } = await qualifyOpenCode({
    test: { stub, tree, version: '2.4.5', database: true, nativeLog: true },
  });
  assert.equal(verdict.qualified, true);
  const capture = await readFile(path.join(root, 'capture', 'launch-argv.jsonl'), 'utf8');
  assert.deepEqual(capture.trimEnd().split(/\r?\n/u).map((line) => JSON.parse(line)), [launches.version, launches.run]);
});

test('rejects a foreign prompt appended to the guarded turn log', async () => {
  const { verdict } = await rehearse({ success: { mode: 'foreign-log-record', sessionId: successSessionId } });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.success.status, 'fail');
  assert.ok(verdict.cases.success.reasons.includes('log-record-unauthorized'));
  assert.ok(!JSON.stringify(verdict).includes('Foreign rehearsal prompt.'));
});

test('rejects changes to the earlier log bytes even with a valid suffix', async () => {
  const { verdict } = await rehearse({
    beforeAfterSnapshot: async ({ dataRoot }) => {
      const log = await open(logPath(dataRoot), 'r+');
      try {
        const { bytesWritten } = await log.write(Buffer.from('T', 'utf8'), 0, 1, 0);
        assert.equal(bytesWritten, 1);
      } finally {
        await log.close();
      }
    },
  });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.success.status, 'fail');
  assert.ok(verdict.cases.success.reasons.includes('log-changed'));
});

test('rejects duplicate host evidence and still compares the after snapshot', async () => {
  const { verdict } = await rehearse({
    beforeAfterSnapshot: async ({ caseRoot }) => {
      const file = path.join(caseRoot, 'capture', 'pids.jsonl');
      const witness = await readFile(file, 'utf8');
      const host = witness.trimEnd().split(/\r?\n/u).find((line) => JSON.parse(line).role === 'host');
      assert.ok(host);
      await appendFile(file, host + '\n', 'utf8');
    },
  });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.success.status, 'fail');
  assert.ok(verdict.cases.success.reasons.includes('log-evidence-invalid'));
  assert.equal(verdict.cases.success.comparison, 'fail');
});

test('fails when the success turn changes one column in the seeded history', async () => {
  const changedValue = 'private_modified_message_type';
  const { verdict } = await rehearse({
    beforeAfterSnapshot: ({ dataRoot, seedSessionId }) => changeMessageType(dataRoot, seedSessionId, changedValue),
  });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.success.status, 'fail');
  assert.ok(verdict.cases.success.reasons.includes('row-changed'));
  assert.ok(!JSON.stringify(verdict).includes(changedValue));
});

test('fails when an unrelated project row is inserted after the guarded turn', async () => {
  const foreignProject = 'private_extra_project';
  const { verdict } = await rehearse({
    beforeAfterSnapshot: ({ dataRoot }) => mutateDatabase(dataRoot, (db) => {
      const { changes } = db.prepare(`
        INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES (?, ?, 1, 1, '[]')
      `).run(foreignProject, path.join(dataRoot, foreignProject));
      assert.equal(changes, 1);
    }),
  });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.success.status, 'fail');
  assert.ok(verdict.cases.success.reasons.includes('insert-unauthorized'));
  assert.ok(!JSON.stringify(verdict).includes(foreignProject));
});

test('stops after an unqualified seed turn', async () => {
  const { verdict, roots } = await rehearse({
    seed: { mode: 'normalize-tool-result', sessionId: seedSessionId },
    beforeAfterSnapshot: () => assert.fail('The guarded turn must not run'),
  });
  assert.equal(verdict.accepted, false);
  assert.deepEqual(verdict.cases.seed, { status: 'inconclusive', reasons: ['seed-not-qualified'] });
  assert.deepEqual(verdict.cases.success, { status: 'inconclusive', reasons: ['seed-not-passed'] });
  assert.deepEqual(verdict.cases.refusal, { status: 'inconclusive', reasons: ['earlier-case-not-passed'] });
  assert.deepEqual(verdict.cases.interrupt, { status: 'inconclusive', reasons: ['earlier-case-not-passed'] });
  assert.equal((await readdir(roots.caseTreesParent)).length, 1);
});

test('stops when qualification passes but the seeded database is absent', async () => {
  const { verdict, roots } = await rehearse({ database: false }, (root, role) => {
    if (role === 'dataRoot') mkdirSync(path.join(root, 'opencode'));
  });
  assert.equal(verdict.accepted, false);
  assert.deepEqual(verdict.cases.seed, { status: 'inconclusive', reasons: ['seed-integrity-unproven'] });
  assert.deepEqual(verdict.cases.success, { status: 'inconclusive', reasons: ['seed-not-passed'] });
  assert.deepEqual(verdict.cases.refusal, { status: 'inconclusive', reasons: ['earlier-case-not-passed'] });
  assert.deepEqual(verdict.cases.interrupt, { status: 'inconclusive', reasons: ['earlier-case-not-passed'] });
  assert.equal((await readdir(roots.caseTreesParent)).length, 1);
});

test('compares the profile after a quiet success failure and skips refusal', async () => {
  const { verdict, roots } = await rehearse({
    success: { mode: 'normalize-tool-result', sessionId: successSessionId },
    betweenCases: () => assert.fail('The handoff must not run'),
  });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.seed.status, 'pass');
  assert.equal(verdict.cases.success.status, 'fail');
  assert.ok(verdict.cases.success.reasons.includes('tool-result-not-exact'));
  assert.equal(verdict.cases.success.comparison, 'pass');
  assert.equal(verdict.cases.success.counts.authorizedSessionRows, 1);
  assert.deepEqual(verdict.cases.refusal, { status: 'inconclusive', reasons: ['earlier-case-not-passed'] });
  assert.deepEqual(verdict.cases.interrupt, { status: 'inconclusive', reasons: ['earlier-case-not-passed'] });
  assert.equal((await readdir(roots.caseTreesParent)).length, 2);
});

test('rejects a guarded turn that reports the seed session again', async () => {
  const { verdict } = await rehearse({ success: { sessionId: seedSessionId, database: false } });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.success.status, 'fail');
  assert.deepEqual(verdict.cases.success.reasons, ['seed-session-reused']);
  assert.equal(verdict.cases.success.comparison, 'pass');
  assert.equal(verdict.cases.success.counts.authorizedSessionRows, 0);
});

test('marks a failed after snapshot inconclusive without leaking the underlying error', async () => {
  const { verdict } = await rehearse({
    beforeAfterSnapshot: ({ dataRoot }) => writeFile(databasePath(dataRoot), 'private_invalid_database', 'utf8'),
  });
  assert.equal(verdict.accepted, false);
  assert.deepEqual(verdict.cases.success, { status: 'inconclusive', reasons: ['after-snapshot-error'] });
  assert.deepEqual(verdict.cases.refusal, { status: 'inconclusive', reasons: ['earlier-case-not-passed'] });
  assert.deepEqual(verdict.cases.interrupt, { status: 'inconclusive', reasons: ['earlier-case-not-passed'] });
});

test('fails refusal when a valid order launches the tool', async () => {
  const { verdict } = await rehearse({ refusal: { sessionId: refusalSessionId, validOrder: true } });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.success.status, 'pass');
  assert.equal(verdict.cases.refusal.status, 'fail');
  assert.deepEqual(verdict.cases.refusal.reasons, ['turn-not-refused']);
  assert.equal(verdict.cases.refusal.comparison, 'pass');
});

for (const [change, betweenCases] of [
  ['log append', ({ dataRoot }) => appendFile(logPath(dataRoot), 'x', 'utf8')],
  ['seed history edit', ({ dataRoot }) => changeMessageType(dataRoot, seedSessionId, 'private_handoff_edit')],
]) {
  test(`stops before allocating the refusal tree after a handoff ${change}`, async () => {
    const { verdict, roots } = await rehearse({ betweenCases });
    assert.equal(verdict.accepted, false);
    assert.equal(verdict.cases.success.status, 'pass');
    assert.deepEqual(verdict.cases.refusal, { status: 'inconclusive', reasons: ['handoff-changed'] });
    assert.equal((await readdir(roots.caseTreesParent)).length, 2);
  });
}

test('fails refusal when it changes the success case message', async () => {
  const changedValue = 'private_refusal_edit';
  const { verdict } = await rehearse({
    beforeAfterSnapshot: ({ caseName, dataRoot }) => {
      if (caseName === 'refusal') changeMessageType(dataRoot, successSessionId, changedValue);
    },
  });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.success.status, 'pass');
  assert.equal(verdict.cases.refusal.status, 'fail');
  assert.ok(verdict.cases.refusal.reasons.includes('row-changed'));
  assert.ok(!JSON.stringify(verdict).includes(changedValue));
});

for (const [sessionId, reason] of [
  [seedSessionId, 'seed-session-reused'],
  [successSessionId, 'success-session-reused'],
]) {
  test(`rejects refusal with ${reason}`, async () => {
    const { verdict } = await rehearse({ refusal: { sessionId, database: false } });
    assert.equal(verdict.accepted, false);
    assert.equal(verdict.cases.success.status, 'pass');
    assert.equal(verdict.cases.refusal.status, 'fail');
    assert.deepEqual(verdict.cases.refusal.reasons, [reason]);
    assert.equal(verdict.cases.refusal.counts.authorizedSessionRows, 0);
  });
}

test('marks refusal inconclusive when its launch evidence is missing', async () => {
  const { verdict } = await rehearse({
    beforeAfterSnapshot: ({ caseName, caseRoot }) => {
      if (caseName === 'refusal') return writeFile(path.join(caseRoot, 'capture', 'pids.jsonl'), '', 'utf8');
    },
  });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.success.status, 'pass');
  assert.deepEqual(verdict.cases.refusal, { status: 'inconclusive', reasons: ['log-evidence-unwitnessed'] });
});

test('marks refusal inconclusive when its after snapshot fails', async () => {
  const { verdict } = await rehearse({
    beforeAfterSnapshot: ({ caseName, dataRoot }) => {
      if (caseName === 'refusal') return writeFile(databasePath(dataRoot), 'private_invalid_database', 'utf8');
    },
  });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.success.status, 'pass');
  assert.deepEqual(verdict.cases.refusal, { status: 'inconclusive', reasons: ['after-snapshot-error'] });
});

test('reports three empty, distinct sibling directories before the first turn', async () => {
  const { roots } = await rehearse({}, (root) => assert.deepEqual(readdirSync(root), []));
  assert.deepEqual(Object.keys(roots).sort(), ['caseTreesParent', 'dataRoot', 'scratchParent']);
  assert.equal(new Set(Object.values(roots)).size, 3);
  assert.equal(new Set(Object.values(roots).map((root) => path.dirname(root))).size, 1);
});

test('CLI reports an unaccepted verdict and uses its owned case tree parent', async () => {
  const tree = makeTempTree('oc-rehearsal-cli-');
  // Node's version fails preflight, exercising production tree routing without running OpenCode.
  const result = spawnSync(process.execPath, [cli, '--opencode-executable', process.execPath], {
    encoding: 'utf8',
    env: { ...process.env, TMP: tree, TEMP: tree, TMPDIR: tree },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout.trimEnd().split(/\r?\n/u).length, 1);
  const verdict = JSON.parse(result.stdout);
  assert.equal(verdict.accepted, false);
  assert.deepEqual(verdict.cases.seed, { status: 'inconclusive', reasons: ['seed-not-qualified'] });
  assert.deepEqual(verdict.cases.interrupt, { status: 'inconclusive', reasons: ['earlier-case-not-passed'] });
  const directories = await readdir(tree);
  assert.equal(directories.length, 3);
  const parent = directories.find((name) => name.startsWith('opencode-cases-'));
  assert.ok(parent);
  assert.equal((await readdir(path.join(tree, parent))).length, 1);
});

test('CLI exits 2 when qualification throws', () => {
  const tree = makeTempTree('oc-rehearsal-cli-error-');
  const result = spawnSync(process.execPath, [cli, '--opencode-executable', path.join(tree, 'missing.exe')], {
    encoding: 'utf8',
    env: { ...process.env, TMP: tree, TEMP: tree, TMPDIR: tree },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /rehearsal-error/u);
});
