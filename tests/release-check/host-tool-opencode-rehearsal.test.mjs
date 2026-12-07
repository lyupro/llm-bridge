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

test('passes the guarded success turn and reports only statuses, reason codes and counts', async () => {
  const { verdict, roots } = await rehearse();
  const json = JSON.stringify(verdict);
  const { cases } = JSON.parse(json);
  assert.deepEqual(Object.keys(verdict).sort(), ['accepted', 'cases']);
  assert.deepEqual(Object.keys(cases).sort(), ['seed', 'success']);
  assert.equal(verdict.accepted, true);
  assert.deepEqual(cases.seed, { status: 'pass', reasons: [] });
  const { counts, ...success } = cases.success;
  assert.deepEqual(success, { status: 'pass', reasons: [], comparison: 'pass' });
  assert.equal(counts.authorizedSessionRows, 1);
  assert.equal(counts.authorizedValueRows, 1);
  assert.ok(counts.logBytesAppended > 0);
  assert.ok(Object.values(counts).every((count) => Number.isSafeInteger(count) && count >= 0));
  for (const value of [seedSessionId, successSessionId, roots.dataRoot, 'Grüße', 'Привет']) {
    assert.ok(!json.includes(value));
  }
  assert.equal((await readdir(roots.caseTreesParent)).length, 2);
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
    beforeAfterSnapshot: ({ dataRoot, seedSessionId }) => mutateDatabase(dataRoot, (db) => {
      const { changes } = db.prepare(`
        UPDATE session_message SET type = ?
        WHERE id = (SELECT id FROM session_message WHERE session_id = ? ORDER BY seq LIMIT 1)
      `).run(changedValue, seedSessionId);
      assert.equal(changes, 1);
    }),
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
  assert.equal((await readdir(roots.caseTreesParent)).length, 1);
});

test('stops when qualification passes but the seeded database is absent', async () => {
  const { verdict, roots } = await rehearse({ database: false }, (root, role) => {
    if (role === 'dataRoot') mkdirSync(path.join(root, 'opencode'));
  });
  assert.equal(verdict.accepted, false);
  assert.deepEqual(verdict.cases.seed, { status: 'inconclusive', reasons: ['seed-integrity-unproven'] });
  assert.deepEqual(verdict.cases.success, { status: 'inconclusive', reasons: ['seed-not-passed'] });
  assert.equal((await readdir(roots.caseTreesParent)).length, 1);
});

test('compares the profile after a quiet turn with a normalized tool result', async () => {
  const { verdict } = await rehearse({ success: { mode: 'normalize-tool-result', sessionId: successSessionId } });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.seed.status, 'pass');
  assert.equal(verdict.cases.success.status, 'fail');
  assert.ok(verdict.cases.success.reasons.includes('tool-result-not-exact'));
  assert.equal(verdict.cases.success.comparison, 'pass');
  assert.equal(verdict.cases.success.counts.authorizedSessionRows, 1);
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
