/** Exercises the evidence that Plan_84 S4c3b3a supplies to the next rehearsal step. */
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  openCodeCasePolicy, OPENCODE_PRIVATE_TABLES,
} from '../../scripts/release-check/host-tool-opencode-case-policy.mjs';
import { compareDataRoot } from '../../scripts/release-check/host-tool-opencode-data-compare.mjs';
import { snapshotDataRoot } from '../../scripts/release-check/host-tool-opencode-data-snapshot.mjs';
import { qualifyOpenCode } from '../../scripts/release-check/host-tool-opencode-qualify.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const stub = fileURLToPath(new URL('./fixtures/host-tool-opencode/fake-opencode.mjs', import.meta.url));

function fake({ dataRoot, ...overrides }) {
  const tree = makeTempTree('opencode-evidence-case-');
  return qualifyOpenCode({ dataRoot, test: { stub, tree, version: '2.4.5', ...overrides } });
}

async function readEvents(root) {
  const stdout = await readFile(path.join(root, 'capture', 'stdout.jsonl'), 'utf8');
  return stdout.trimEnd().split(/\r?\n/u).map((line) => JSON.parse(line));
}

test('reports the configured session, case worktree and exact UTF-8 tool result', async () => {
  const sessionId = 'ses_plan84_evidence';
  const { root, verdict } = await fake({ sessionId });
  assert.equal(verdict.qualified, true);
  assert.equal(verdict.sessionId, sessionId);
  assert.equal(verdict.projectWorktree, path.join(root, 'project'));
  assert.equal(verdict.toolResultExact, true);
  const events = await readEvents(root);
  assert.deepEqual([...new Set(events.map((event) => event.sessionID))], [sessionId]);
  assert.equal(events.find(({ type }) => type === 'tool_use').part.state.output, 'Grüße\r\nПривет\r\n');
  await assert.rejects(stat(path.join(root, 'data', 'opencode', 'opencode.db')), { code: 'ENOENT' });
});

test('retains both turn histories in the caller-owned data root', async () => {
  const dataRoot = makeTempTree('opencode-evidence-data-');
  const first = await fake({ dataRoot, database: true, sessionId: 'ses_first' });
  const second = await fake({ dataRoot, database: true, sessionId: 'ses_second' });
  for (const { root, verdict } of [first, second]) {
    assert.equal(verdict.qualified, true, verdict.error);
    await assert.rejects(stat(path.join(root, 'data', 'opencode', 'opencode.db')), { code: 'ENOENT' });
  }
  const db = new DatabaseSync(path.join(dataRoot, 'opencode', 'opencode.db'), { readOnly: true });
  try {
    const sessions = db.prepare(`
      SELECT session_v2.id, project.worktree
      FROM session_v2 JOIN project ON project.id = session_v2.project_id
      ORDER BY session_v2.id
    `).all();
    assert.deepEqual(
      sessions.map(({ id, worktree }) => [id, worktree]),
      [['ses_first', first], ['ses_second', second]].map(([id, { root }]) =>
        [id, path.join(root, 'project').replaceAll('\\', '/')]),
    );
    assert.equal(db.prepare('SELECT count(*) AS count FROM project').get().count, 2);
    for (const { id } of sessions) {
      const messages = db.prepare('SELECT type FROM session_message WHERE session_id = ? ORDER BY seq').all(id);
      assert.deepEqual(messages.map(({ type }) => type), ['user', 'assistant', 'tool', 'assistant']);
      const parts = db.prepare(`
        SELECT p.type, m.session_id AS message_session_id FROM session_part AS p
        JOIN session_message AS m ON m.id = p.message_id WHERE p.session_id = ? ORDER BY m.seq
      `).all(id);
      assert.deepEqual(parts.map(({ type, message_session_id }) => [type, message_session_id]),
        [['tool', id], ['text', id]]);
      const state = db.prepare('SELECT initial_values, current_values FROM instruction_state WHERE session_id = ?').get(id);
      const blob = db.prepare('SELECT hash FROM instruction_blob WHERE hash = ?');
      for (const map of [state.initial_values, state.current_values]) {
        const refs = Object.values(JSON.parse(map));
        assert.ok(refs.length > 0);
        for (const hash of refs) assert.ok(blob.get(hash));
      }
      assert.ok(db.prepare('SELECT seq FROM event_sequence WHERE aggregate_id = ?').get(id));
    }
    for (const table of OPENCODE_PRIVATE_TABLES) {
      assert.equal(db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count, 0);
    }
  } finally {
    db.close();
  }
});

test('the OpenCode policy accepts a new fixture turn after a seed turn', async () => {
  const dataRoot = makeTempTree('opencode-evidence-policy-data-');
  const scratchParent = makeTempTree('opencode-evidence-policy-scratch-');
  const profile = path.join(dataRoot, 'opencode');
  const capture = () => snapshotDataRoot(profile, { scratchParent, privateTables: OPENCODE_PRIVATE_TABLES });

  const seed = await fake({ dataRoot, database: true, sessionId: 'ses_seed' });
  assert.equal(seed.verdict.qualified, true, seed.verdict.error);
  const before = await capture();
  assert.equal(before.integrityText, 'ok');
  assert.equal(before.getTable('session_v2').rowCount, 1);
  assert.equal(before.getTable('space').rowCount, 1);
  assert.equal(before.getTable('migration').rowCount, 3);

  const { verdict } = await fake({ dataRoot, database: true, sessionId: 'ses_guarded' });
  assert.equal(verdict.qualified, true, verdict.error);
  assert.equal(verdict.toolResultExact, true);
  const policy = openCodeCasePolicy({
    sessionIds: [verdict.sessionId], projectWorktree: verdict.projectWorktree, allowDatabaseChurn: true,
  });
  const after = await capture();
  const result = compareDataRoot(before, after, policy);
  assert.equal(result.verdict, 'pass', JSON.stringify(result));
  assert.equal(result.counts.authorizedSessionRows, 1);
  assert.equal(result.counts.authorizedValueRows, 1);
  assert.equal(result.counts.authorizedChildRows, 8);
  assert.equal(result.counts.authorizedReferenceRows, 2);
  assert.deepEqual(after.getTableDefinition('session_part').primaryKeyColumns, ['message_id', 'ordinal']);
  assert.deepEqual(after.getTableDefinition('space').primaryKeyColumns, ['space', 'key']);
});

test('reports a normalized tool result without changing the existing qualification rule', async () => {
  const { root, verdict } = await fake({ mode: 'normalize-tool-result' });
  const events = await readEvents(root);
  assert.equal(events.find(({ type }) => type === 'tool_use').part.state.output, 'Grüße\nПривет\n');
  assert.equal(verdict.toolResultExact, false);
  assert.equal(verdict.toolCompleted, false);
  assert.equal(verdict.continuationSeen, true);
  assert.equal(verdict.finalText, true);
  assert.equal(verdict.qualified, false);
});
