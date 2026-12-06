/** Plan_84 D10 checks authorization from case evidence against real SQLite snapshots. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { compareDataRoot } from '../../scripts/release-check/host-tool-opencode-data-compare.mjs';
import { readPolicy } from '../../scripts/release-check/host-tool-opencode-data-policy.mjs';
import { snapshotDataRoot } from '../../scripts/release-check/host-tool-opencode-data-snapshot.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const worktree = 'C:/fixtures/case-worktree-canary';
const projectId = 'case-project-id';
const sessionId = 'case-session-id';
const oldSession = 'historical-session-id';
const [firstHash, secondHash, oldHash, orphanHash, oldReference, rejectedHash] =
  ['first', 'second', 'old', 'orphan', 'old-reference', 'rejected'].map((name) => `synthetic-hash-${name}`);
const payload = JSON.stringify({ first: firstHash, second: secondHash, shared: oldHash });
const historicalPayload = JSON.stringify({ old: oldReference });
const rejectedPayload = JSON.stringify({ rejected: rejectedHash });
const brokenPayload = `{"broken":"${firstHash}"`;

const seed = `
  CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT, marker);
  CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT);
  CREATE TABLE state (id TEXT PRIMARY KEY, session_id TEXT, payload);
  CREATE TABLE blob (hash TEXT PRIMARY KEY, content TEXT);
  CREATE TABLE project_child (id TEXT PRIMARY KEY, project_id TEXT);
  CREATE TABLE linked_blob (hash TEXT PRIMARY KEY);
  CREATE TABLE no_key (hash TEXT);
  CREATE TABLE composite_key (hash TEXT, version INTEGER, PRIMARY KEY (hash, version));
  CREATE TABLE migrations (id INTEGER PRIMARY KEY);
  CREATE TABLE private_data (id TEXT PRIMARY KEY, source TEXT);
  INSERT INTO session VALUES ('${oldSession}', 'old-project-id');
  INSERT INTO state VALUES ('historical-state-id', '${oldSession}', '${historicalPayload}');
  INSERT INTO blob VALUES ('${oldHash}', 'old content');
`;
const inserts = `
  INSERT INTO project VALUES ('${projectId}', '${worktree}', 9007199254740993);
  INSERT INTO session VALUES ('${sessionId}', '${projectId}');
  INSERT INTO state VALUES ('case-state-id', '${sessionId}', '${payload}');
  INSERT INTO blob VALUES ('${firstHash}', 'first content'), ('${secondHash}', 'second content');
`;

function policy() {
  return {
    sessions: { table: 'session', ids: [sessionId] },
    children: [{ table: 'state', column: 'session_id', parent: 'session' }],
    migrationTables: ['migrations'],
    allowDatabaseChurn: true,
    values: [{ table: 'project', columns: ['worktree'], tuples: [[worktree]] }],
    references: [{ table: 'blob', from: 'state', column: 'payload', selector: 'json-object-values' }],
  };
}

function checkPrivacy(result) {
  const canaries = [
    worktree, projectId, sessionId, oldSession, firstHash, secondHash, oldHash,
    orphanHash, oldReference, rejectedHash, payload, historicalPayload, rejectedPayload, brokenPayload,
  ];
  assert.ok(Object.values(result.counts).every((count) => typeof count === 'number'));
  for (const text of [JSON.stringify(result), inspect(result, { showHidden: true, depth: null })]) {
    for (const canary of canaries) assert.ok(!text.includes(canary), 'verdict leaked fixture data');
  }
}

function assertPass(result, { sessions = 1, children = 1, values = 1, references = 2 } = {}) {
  assert.equal(result.verdict, 'pass');
  assert.deepEqual(result.reasons, []);
  assert.equal(result.counts.authorizedSessionRows, sessions);
  assert.equal(result.counts.authorizedChildRows, children);
  assert.equal(result.counts.authorizedValueRows, values);
  assert.equal(result.counts.authorizedReferenceRows, references);
  checkPrivacy(result);
}

function assertFailure(result, verdict, ...reasons) {
  assert.equal(result.verdict, verdict);
  assert.deepEqual(result.reasons, ['inventory-changed', ...reasons].sort());
  checkPrivacy(result);
}

async function passingBase() {
  const root = makeTempTree('opencode-rules-data-');
  const scratchParent = makeTempTree('opencode-rules-scratch-');
  const capture = () => snapshotDataRoot(root, { scratchParent, privateTables: ['private_data'] });
  function sql(statement) {
    const db = new DatabaseSync(path.join(root, 'opencode.db'));
    try {
      db.exec(statement);
    } finally {
      db.close();
    }
  }
  sql(seed);
  const before = await capture();
  sql(inserts);
  const after = await capture();
  const result = compareDataRoot(before, after, policy());
  assertPass(result);
  assert.equal(result.counts.rowsInserted, 5);
  return { before, after, capture, sql };
}

test('authorizes the observed insertion shape and reuses an existing referenced blob', async () => {
  await passingBase();
});

for (const [label, statement, reason] of [
  ['a project outside the witnessed worktree', "INSERT INTO project VALUES ('unrelated', 'C:/elsewhere', NULL)",
    'insert-unauthorized'],
  ['an orphan blob', `INSERT INTO blob VALUES ('${orphanHash}', 'extra')`, 'parent-unauthorized'],
  ['a blob referenced only by an old state row', `INSERT INTO blob VALUES ('${oldReference}', 'extra')`,
    'parent-unauthorized'],
  ['an edited old blob', `UPDATE blob SET content = 'edited content' WHERE hash = '${oldHash}'`, 'row-changed'],
]) {
  test(`rejects ${label} alongside the passing inserts`, async () => {
    const { before, capture, sql } = await passingBase();
    sql(statement);
    const result = compareDataRoot(before, await capture(), policy());
    assertFailure(result, 'fail', reason);
    assert.equal(result.counts.authorizedValueRows, 1);
    assert.equal(result.counts.authorizedReferenceRows, 2);
  });
}

test('matches whole tuples even when all individual column values appear in evidence', async () => {
  const { before, after, capture, sql } = await passingBase();
  const rules = policy();
  rules.values = [{
    table: 'project', columns: ['worktree', 'id'],
    tuples: [[worktree, projectId], ['C:/second-worktree', 'second-project-id']],
  }];
  assertPass(compareDataRoot(before, after, rules));
  sql(`INSERT INTO project VALUES ('second-project-id', '${worktree}', NULL)`);
  const result = compareDataRoot(before, await capture(), rules);
  assertFailure(result, 'fail', 'insert-unauthorized');
  assert.equal(result.counts.authorizedValueRows, 1);
});

test('matches bigint and null exactly and keeps equally spelled text distinct', async () => {
  const { before, after, capture, sql } = await passingBase();
  const rules = policy();
  rules.values[0] = {
    table: 'project', columns: ['worktree', 'marker'],
    tuples: [[worktree, 9007199254740993n], ['C:/nullable-fixture', null]],
  };
  assertPass(compareDataRoot(before, after, rules));
  sql("INSERT INTO project VALUES ('nullable-project-id', 'C:/nullable-fixture', NULL)");
  assertPass(compareDataRoot(before, await capture(), rules), { values: 2 });
  sql(`INSERT INTO project VALUES ('text-marker-id', '${worktree}', '9007199254740993')`);
  const result = compareDataRoot(before, await capture(), rules);
  assertFailure(result, 'fail', 'insert-unauthorized');
  assert.equal(result.counts.authorizedValueRows, 2);
});

test('a rejected state row cannot authorize a blob', async () => {
  const { before, capture, sql } = await passingBase();
  sql(`INSERT INTO state VALUES ('foreign-state-id', '${oldSession}', '${rejectedPayload}')`);
  const rejectedState = compareDataRoot(before, await capture(), policy());
  assertFailure(rejectedState, 'fail', 'parent-unauthorized');
  assert.equal(rejectedState.counts.authorizedChildRows, 1);
  sql(`INSERT INTO blob VALUES ('${rejectedHash}', 'extra')`);
  const rejectedBlob = compareDataRoot(before, await capture(), policy());
  assertFailure(rejectedBlob, 'fail', 'parent-unauthorized');
  assert.equal(rejectedBlob.counts.rowsInserted, 7);
  assert.equal(rejectedBlob.counts.authorizedChildRows, 1);
  assert.equal(rejectedBlob.counts.authorizedReferenceRows, 2);
});

for (const [label, carrier] of [
  ['invalid JSON', brokenPayload],
  ['a JSON array', JSON.stringify([firstHash, secondHash])],
  ['a JSON scalar', JSON.stringify(firstHash)],
  ['JSON null', 'null'],
  ['JSON keys and nested values', JSON.stringify({ [firstHash]: 10, nested: { blob: secondHash } })],
]) {
  test(`produces no reference keys from ${label}`, async () => {
    const { before, capture, sql } = await passingBase();
    sql(`UPDATE state SET payload = '${carrier}' WHERE id = 'case-state-id'`);
    const result = compareDataRoot(before, await capture(), policy());
    assertFailure(result, 'fail', 'parent-unauthorized');
    assert.equal(result.counts.authorizedChildRows, 1);
    assert.equal(result.counts.authorizedReferenceRows, 0);
  });
}

test('resolves mixed rules in dependency order and lets value rows authorize children', async () => {
  const { before, capture, sql } = await passingBase();
  const rules = policy();
  rules.references.unshift({ table: 'linked_blob', from: 'blob', column: 'hash', selector: 'value' });
  rules.children.unshift({ table: 'project_child', column: 'project_id', parent: 'project' });
  sql(`
    INSERT INTO linked_blob VALUES ('${firstHash}');
    INSERT INTO project_child VALUES ('case-project-child-id', '${projectId}');
  `);
  assertPass(compareDataRoot(before, await capture(), rules), { children: 2, references: 3 });
  sql(`INSERT INTO linked_blob VALUES ('${oldHash}')`);
  const result = compareDataRoot(before, await capture(), rules);
  assertFailure(result, 'fail', 'parent-unauthorized');
  assert.equal(result.counts.authorizedReferenceRows, 3);
});

test('value evidence can authorize a row and its child without a session witness', async () => {
  const { before, capture, sql } = await passingBase();
  const rules = policy();
  rules.sessions.ids = [];
  rules.children.push({ table: 'project_child', column: 'project_id', parent: 'project' });
  sql(`
    DELETE FROM session WHERE id = '${sessionId}';
    DELETE FROM state WHERE id = 'case-state-id';
    DELETE FROM blob WHERE hash IN ('${firstHash}', '${secondHash}');
    INSERT INTO project_child VALUES ('case-project-child-id', '${projectId}');
  `);
  assertPass(compareDataRoot(before, await capture(), rules), { sessions: 0, references: 0 });
});

const reference = (table, from, column = 'hash', selector = 'value') => ({ table, from, column, selector });

for (const [label, change] of [
  ['unknown selector', (rules) => { rules.references[0].selector = 'toString'; }],
  ['missing reference column', (rules) => { rules.references[0].column = 'missing'; }],
  ['missing tuple column', (rules) => { rules.values[0].columns = ['missing']; }],
  ['tuple length mismatch', (rules) => { rules.values[0].tuples = [[worktree, null]]; }],
  ['duplicate table rule', (rules) => { rules.references.push(reference('project', 'blob')); }],
  ['duplicate reference rule', (rules) => { rules.references.push(reference('blob', 'session', 'id')); }],
  ['unseeded reference cycle', (rules) => {
    rules.references = [reference('blob', 'linked_blob'), reference('linked_blob', 'blob')];
  }],
  ['missing source rule', (rules) => { rules.references = [reference('blob', 'linked_blob')]; }],
  ['reference target with no declared key', (rules) => { rules.references[0].table = 'no_key'; }],
  ['reference target with a composite key', (rules) => { rules.references[0].table = 'composite_key'; }],
  ['migration target', (rules) => { rules.references[0].table = 'migrations'; }],
  ['private value target', (rules) => { rules.values[0].table = 'private_data'; }],
  ['private reference source', (rules) => { rules.references[0].from = 'private_data'; }],
]) {
  test(`rejects malformed policy (${label})`, async () => {
    const { before, after } = await passingBase();
    const rules = policy();
    change(rules);
    assertFailure(compareDataRoot(before, after, rules), 'inconclusive', 'policy-invalid');
  });
}

test('rejects a reference column missing from the case schema', async () => {
  const { before, capture, sql } = await passingBase();
  sql('ALTER TABLE state RENAME COLUMN payload TO renamed_payload');
  const result = compareDataRoot(before, await capture(), policy());
  assertFailure(result, 'inconclusive', 'policy-invalid', 'schema-changed');
});

test('validation copies evidence into an immutable graph', () => {
  const rules = policy();
  const bytes = Uint8Array.of(42);
  rules.sessions.ids = [bytes];
  const graph = readPolicy(rules);
  const value = graph.orderedRules.find((rule) => rule.kind === 'value');
  bytes[0] = 0;
  rules.values[0].columns[0] = 'id';
  rules.values[0].tuples[0][0] = 'edited';
  assert.ok(graph.session.allows(Uint8Array.of(42)));
  assert.deepEqual(value.columns, ['worktree']);
  assert.deepEqual(value.tuples, [[worktree]]);
  for (const part of [graph, graph.tables, graph.migrationTables, graph.orderedRules,
    ...graph.orderedRules, value.columns, value.tuples, ...value.tuples]) {
    assert.ok(Object.isFrozen(part));
  }
});
