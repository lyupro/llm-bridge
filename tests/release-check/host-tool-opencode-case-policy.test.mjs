/** Plan_84 S4c3b2 exercises the witnessed 2.4.5 links with SQLite and seeded history. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  emptyPolicy, openCodeCasePolicy, OPENCODE_MIGRATION_TABLES, OPENCODE_PRIVATE_TABLES,
} from '../../scripts/release-check/host-tool-opencode-case-policy.mjs';
import { compareDataRoot } from '../../scripts/release-check/host-tool-opencode-data-compare.mjs';
import { readPolicy } from '../../scripts/release-check/host-tool-opencode-data-policy.mjs';
import { snapshotDataRoot } from '../../scripts/release-check/host-tool-opencode-data-snapshot.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const evidence = {
  sessionIds: ['new-session'], projectWorktree: 'C:\\fixtures\\case-worktree-é', allowDatabaseChurn: true,
};

const seed = `
  CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL);
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id));
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session_v2(id));
  CREATE TABLE session_part (
    message_id TEXT NOT NULL REFERENCES session_message(id),
    session_id TEXT NOT NULL REFERENCES session_v2(id),
    ordinal INTEGER NOT NULL,
    PRIMARY KEY (message_id, ordinal)
  );
  CREATE TABLE instruction_state (
    session_id TEXT PRIMARY KEY REFERENCES session_v2(id), initial_values TEXT NOT NULL, current_values TEXT NOT NULL
  );
  CREATE TABLE instruction_blob (hash TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
  CREATE TABLE space (space TEXT NOT NULL, key TEXT NOT NULL, value TEXT, PRIMARY KEY (space, key));
  CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
  CREATE TABLE account (id TEXT PRIMARY KEY);
  CREATE TABLE control_account (email TEXT NOT NULL, url TEXT NOT NULL, PRIMARY KEY (email, url));
  CREATE TABLE credential (id TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE account_state (id INTEGER PRIMARY KEY);

  INSERT INTO project VALUES ('old-project', 'C:/fixtures/old-worktree');
  INSERT INTO session_v2 VALUES ('old-session', 'old-project');
  INSERT INTO session_message VALUES ('old-message', 'old-session');
  INSERT INTO session_part VALUES ('old-message', 'old-session', 0);
  INSERT INTO instruction_state VALUES ('old-session', '{"loaded":"old-hash"}', '{"absent":"old-only-hash"}');
  INSERT INTO instruction_blob VALUES ('old-hash', 'seeded instructions');
  INSERT INTO event_sequence VALUES ('old-session', 1);
  INSERT INTO space VALUES ('', 'epoch', 'seeded-epoch');
  INSERT INTO migration VALUES ('seed-migration', 1);
  INSERT INTO credential VALUES ('seed-credential', 'synthetic credential');
`;

const caseInserts = `
  INSERT INTO project VALUES ('new-project', 'C:/fixtures/case-worktree-é');
  INSERT INTO session_v2 VALUES ('new-session', 'new-project');
  INSERT INTO session_message VALUES ('new-message', 'new-session');
  INSERT INTO session_part VALUES ('new-message', 'new-session', 0);
  INSERT INTO instruction_state VALUES ('new-session', '{"first":"initial-hash"}', '{"later":"current-hash"}');
  INSERT INTO instruction_blob VALUES ('initial-hash', 'initial instructions'), ('current-hash', 'current instructions');
  INSERT INTO event_sequence VALUES ('new-session', 1);
`;

async function fixture() {
  const root = makeTempTree('opencode-case-policy-data-');
  const scratchParent = makeTempTree('opencode-case-policy-scratch-');
  const capture = () => snapshotDataRoot(root, { scratchParent, privateTables: OPENCODE_PRIVATE_TABLES });
  function sql(statement) {
    const db = new DatabaseSync(path.join(root, 'opencode.db'));
    try {
      db.exec(statement);
    } finally {
      db.close();
    }
  }
  sql(seed);
  return { before: await capture(), capture, sql };
}

test('authorizes the observed new case, including a blob referenced only in current_values', async () => {
  const policy = openCodeCasePolicy(evidence);
  const { before, capture, sql } = await fixture();
  sql(caseInserts);
  const after = await capture();
  const result = compareDataRoot(before, after, policy);
  assert.equal(result.verdict, 'pass');
  assert.deepEqual(result.reasons, []);
  assert.equal(result.counts.authorizedSessionRows, 1);
  assert.equal(result.counts.authorizedValueRows, 1);
  assert.equal(result.counts.authorizedChildRows, 4);
  assert.equal(result.counts.authorizedReferenceRows, 2);
  assert.deepEqual(OPENCODE_PRIVATE_TABLES, ['account', 'control_account', 'credential', 'account_state']);
  assert.deepEqual(OPENCODE_MIGRATION_TABLES, ['migration']);
  assert.ok(Object.isFrozen(OPENCODE_PRIVATE_TABLES));
  assert.ok(Object.isFrozen(OPENCODE_MIGRATION_TABLES));
  for (const name of OPENCODE_PRIVATE_TABLES) {
    assert.ok(!before.tableNames.includes(name));
    assert.ok(!after.tableNames.includes(name));
  }
  const strict = compareDataRoot(before, after, openCodeCasePolicy({ ...evidence, allowDatabaseChurn: false }));
  assert.equal(strict.verdict, 'fail');
  assert.deepEqual(strict.reasons, ['inventory-changed']);
});

for (const [label, statement, reason] of [
  ['message attached to the old session',
    "INSERT INTO session_message VALUES ('extra-message', 'old-session')", 'parent-unauthorized'],
  ['part with a new message and old session',
    "INSERT INTO session_part VALUES ('new-message', 'old-session', 1)", 'parent-unauthorized'],
  ['blob with no reference',
    "INSERT INTO instruction_blob VALUES ('orphan-hash', 'unreferenced')", 'parent-unauthorized'],
  ['blob referenced only by the old state',
    "INSERT INTO instruction_blob VALUES ('old-only-hash', 'referenced by history only')", 'parent-unauthorized'],
  ['second project with a different worktree',
    "INSERT INTO project VALUES ('other-project', 'C:/fixtures/other-worktree')", 'insert-unauthorized'],
  ['space row after seeding',
    "INSERT INTO space VALUES ('', 'extra', 'extra space')", 'insert-unauthorized'],
  ['sequence for an unwitnessed session',
    "INSERT INTO event_sequence VALUES ('unwitnessed-session', 1)", 'parent-unauthorized'],
  ['migration row after seeding',
    "INSERT INTO migration VALUES ('extra-migration', 2)", 'migration-changed'],
  ['private credential change',
    "UPDATE credential SET value = 'different synthetic credential'", 'credential-changed'],
]) {
  test(`rejects a ${label}`, async () => {
    const policy = openCodeCasePolicy(evidence);
    const { before, capture, sql } = await fixture();
    sql(caseInserts);
    sql(statement);
    const result = compareDataRoot(before, await capture(), policy);
    assert.equal(result.verdict, 'fail');
    assert.deepEqual(result.reasons, ['inventory-changed', reason].sort());
    assert.equal(result.counts.authorizedReferenceRows, 2);
  });
}

test('requires a part to agree with its own message even when both sessions are witnessed', async () => {
  const policy = openCodeCasePolicy({ ...evidence, sessionIds: ['new-session', 'second-session'] });
  const { before, capture, sql } = await fixture();
  sql(caseInserts);
  sql(`
    INSERT INTO session_v2 VALUES ('second-session', 'new-project');
    INSERT INTO session_message VALUES ('second-message', 'second-session');
    INSERT INTO session_part VALUES ('new-message', 'second-session', 1);
  `);
  const result = compareDataRoot(before, await capture(), policy);
  assert.equal(result.verdict, 'fail');
  assert.deepEqual(result.reasons, ['inventory-changed', 'parent-unauthorized']);
  assert.equal(result.counts.authorizedSessionRows, 2);
});

test('requires every consistency pair to match the selected parent', async () => {
  const policy = openCodeCasePolicy(evidence);
  const partRule = policy.children.find(({ table }) => table === 'session_part');
  partRule.consistent.push(['message_id', 'id']);
  const { before, capture, sql } = await fixture();
  sql(caseInserts);
  const after = await capture();
  assert.equal(compareDataRoot(before, after, policy).verdict, 'pass');
  partRule.consistent[1][1] = 'session_id';
  const result = compareDataRoot(before, after, policy);
  assert.equal(result.verdict, 'fail');
  assert.deepEqual(result.reasons, ['inventory-changed', 'parent-unauthorized']);
});

test('strict handoff accepts identical snapshots and rejects physical churn and insertions', async () => {
  const { before, capture, sql } = await fixture();
  const policy = emptyPolicy();
  assert.equal(compareDataRoot(before, await capture(), policy).verdict, 'pass');
  sql('PRAGMA user_version = 1');
  const churn = compareDataRoot(before, await capture(), policy);
  assert.equal(churn.verdict, 'fail');
  assert.deepEqual(churn.reasons, ['inventory-changed']);
  sql(caseInserts);
  const changed = compareDataRoot(before, await capture(), policy);
  assert.equal(changed.verdict, 'fail');
  assert.deepEqual(changed.reasons, ['insert-unauthorized', 'inventory-changed']);
});

test('validates case inputs and copies the witnessed IDs', () => {
  for (const sessionIds of [undefined, 'new-session', Array(1), [1], [''], ['duplicate', 'duplicate']]) {
    assert.throws(() => openCodeCasePolicy({ ...evidence, sessionIds }), { name: 'TypeError', message: /sessionIds/ });
  }
  for (const projectWorktree of [undefined, '', 'relative/path', 'C:relative', '\\root-relative', '/bad\0path']) {
    assert.throws(() => openCodeCasePolicy({ ...evidence, projectWorktree }), { name: 'TypeError', message: /projectWorktree/ });
  }
  for (const allowDatabaseChurn of [undefined, null, 0, 'true']) {
    assert.throws(() => openCodeCasePolicy({ ...evidence, allowDatabaseChurn }),
      { name: 'TypeError', message: /allowDatabaseChurn/ });
  }
  for (const [input, normalized] of [
    ['/fixtures/worktree', '/fixtures/worktree'],
    ['\\\\server\\share\\worktree', '//server/share/worktree'],
  ]) {
    const policy = openCodeCasePolicy({ ...evidence, sessionIds: [], projectWorktree: input });
    assert.deepEqual(policy.sessions.ids, []);
    assert.deepEqual(policy.values[0].tuples, [[normalized]]);
  }
  const sessionIds = ['original'];
  const policy = openCodeCasePolicy({ ...evidence, sessionIds });
  sessionIds[0] = 'changed';
  assert.deepEqual(policy.sessions.ids, ['original']);
});

test('parses consistency pairs and reference columns as copied, immutable evidence', () => {
  const policy = openCodeCasePolicy(evidence);
  const partRule = policy.children.find(({ table }) => table === 'session_part');
  partRule.consistent.push(['message_id', 'id']);
  const graph = readPolicy(policy);
  const part = graph.orderedRules.find(({ table }) => table === 'session_part');
  const reference = graph.orderedRules.find(({ kind }) => kind === 'reference');
  partRule.consistent[0][0] = 'changed';
  policy.references[0].column[1] = 'changed';
  assert.deepEqual(part.consistent, [['session_id', 'session_id'], ['message_id', 'id']]);
  assert.deepEqual(reference.columns, ['initial_values', 'current_values']);
  for (const item of [part.consistent, ...part.consistent, reference.columns]) assert.ok(Object.isFrozen(item));
});

test('rejects malformed consistency pairs and malformed column lists', () => {
  for (const consistent of [undefined, null, 'session_id', Array(1), [['session_id']], [['session_id', 1]]]) {
    const policy = openCodeCasePolicy(evidence);
    policy.children.find(({ table }) => table === 'session_part').consistent = consistent;
    assert.equal(readPolicy(policy), undefined);
  }
  for (const column of [undefined, [], Array(1), ['initial_values', ''], ['initial_values', 1]]) {
    const policy = openCodeCasePolicy(evidence);
    policy.references[0].column = column;
    assert.equal(readPolicy(policy), undefined);
  }
});

test('reports policy-invalid for a missing column on either side of a pair or in a reference list', async () => {
  const { before, capture, sql } = await fixture();
  sql(caseInserts);
  const after = await capture();
  for (const change of [
    (part) => { part.consistent[0][0] = 'missing'; },
    (part) => { part.consistent[0][1] = 'missing'; },
    (_part, reference) => { reference.column[1] = 'missing'; },
  ]) {
    const policy = openCodeCasePolicy(evidence);
    change(policy.children.find(({ table }) => table === 'session_part'), policy.references[0]);
    assert.ok(readPolicy(policy));
    const result = compareDataRoot(before, after, policy);
    assert.equal(result.verdict, 'inconclusive');
    assert.deepEqual(result.reasons, ['inventory-changed', 'policy-invalid']);
  }
});
