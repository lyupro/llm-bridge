/** Plan_84 D8/D9 red probes use real captures of synthetic SQLite roots. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { compareDataRoot, DATA_ROOT_COMPARE_REASONS } from '../../scripts/release-check/host-tool-opencode-data-compare.mjs';
import { snapshotDataRoot } from '../../scripts/release-check/host-tool-opencode-data-snapshot.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const [authBefore, authAfter] = ['synthetic auth canary A', 'synthetic auth canary B'];
const [tokenA, tokenB] = ['synthetic credential canary A', 'synthetic credential canary B'];
const sessionId = 'case-session-key';
const caseInserts = `
  INSERT INTO session VALUES ('${sessionId}');
  INSERT INTO message VALUES ('case-message-key', '${sessionId}', 'case-private-message', NULL);
  INSERT INTO part VALUES ('case-part-key', 'case-message-key', X'0042');
`;
const seed = `
  CREATE TABLE session (id TEXT PRIMARY KEY);
  CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, body TEXT,
    optional TEXT CHECK (optional IS NULL OR optional = ''));
  CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, payload BLOB);
  CREATE TABLE migrations (id INTEGER PRIMARY KEY, checksum TEXT);
  CREATE TABLE auxiliary (id INTEGER PRIMARY KEY, value);
  CREATE INDEX message_lookup ON message(body);
  INSERT INTO session VALUES ('old-session-key');
  INSERT INTO message VALUES ('old-message-key', 'old-session-key', 'old-private-message', NULL);
  INSERT INTO part VALUES ('old-part-key', 'old-message-key', X'00FF10');
  INSERT INTO migrations VALUES (1, 'private-migration-record');
  INSERT INTO auxiliary VALUES (9007199254740993, 9007199254740993);
`;

function policy(ids = [sessionId]) {
  return {
    sessions: { table: 'session', ids },
    // Advisor r2 requires authorization to propagate from the session even
    // when the policy lists descendants before their parents.
    children: [
      { table: 'part', column: 'message_id', parent: 'message' },
      { table: 'message', column: 'session_id', parent: 'session' },
    ],
    migrationTables: ['migrations'],
    allowDatabaseChurn: true,
  };
}

function dataRoot(privateTables = []) {
  const root = makeTempTree('opencode-compare-data-');
  const scratchParent = makeTempTree('opencode-compare-scratch-');
  const database = path.join(root, 'opencode.db');
  return {
    root, database, auth: path.join(root, 'auth.json'),
    capture: (names = privateTables) => snapshotDataRoot(root, { scratchParent, privateTables: names }),
    sql(statement) {
      const db = new DatabaseSync(database);
      try {
        db.exec(statement);
      } finally {
        db.close();
      }
    },
  };
}

function checkVerdict(result, expected, ...codes) {
  assert.equal(result.verdict, expected);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.counts));
  assert.ok(Object.isFrozen(result.reasons));
  assert.ok(Object.values(result.counts).every((count) => typeof count === 'number'));
  assert.deepEqual(result.reasons, [...new Set(result.reasons)].sort());
  for (const reason of result.reasons) assert.ok(DATA_ROOT_COMPARE_REASONS.includes(reason));
  for (const code of codes) assert.ok(result.reasons.includes(code), `missing reason ${code}`);
  if (expected === 'pass') assert.deepEqual(result.reasons, []);
}

function checkPrivate(result) {
  const privateValues = [
    'old-session-key', 'old-message-key', 'old-part-key', 'old-private-message',
    sessionId, 'case-message-key', 'case-part-key', 'case-private-message',
    'edited-private-message', 'private-migration-record', '9007199254740993',
    authBefore, authAfter, tokenA, tokenB,
    ...[authBefore, authAfter, tokenA, tokenB].map((value) => createHash('sha256').update(value, 'utf8').digest('hex')),
  ];
  for (const text of [JSON.stringify(result), inspect(result, { showHidden: true, depth: null })]) {
    for (const value of privateValues) assert.ok(!text.includes(value), 'verdict leaked fixture data');
  }
}

async function passingBase(privateTables = []) {
  const fixture = dataRoot(privateTables);
  fixture.sql(seed);
  if (privateTables.length) fixture.sql(`CREATE TABLE account (id TEXT PRIMARY KEY, token);
    INSERT INTO account VALUES (NULL, '${tokenA}'), (NULL, '${tokenB}'), (NULL, '${tokenA}')`);
  await fs.writeFile(fixture.auth, authBefore, 'utf8');
  const before = await fixture.capture();
  fixture.sql(caseInserts);
  const after = await fixture.capture();
  const result = compareDataRoot(before, after, policy());
  checkVerdict(result, 'pass');
  return { ...fixture, before, after, result };
}

for (const [label, statement, ...extra] of [
  ['equal-length edit', `UPDATE account SET token = '${tokenB}' WHERE rowid = 1`],
  ['type change', 'UPDATE account SET token = CAST(token AS BLOB) WHERE rowid = 1'],
  ['insert', `INSERT INTO account VALUES (NULL, '${tokenB}')`],
  ['delete', 'DELETE FROM account WHERE rowid = 1'],
  ['drop', 'DROP TABLE account', 'schema-changed'],
]) {
  test(`D10 detects a private table ${label} without exposing private data`, async () => {
    const { before, capture, sql, result: base } = await passingBase(['account']);
    sql(statement);
    const result = compareDataRoot(before, await capture(), policy());
    const reasons = ['credential-changed', 'inventory-changed', ...extra];
    assert.deepEqual(result, { verdict: 'fail', reasons, counts: base.counts });
    checkPrivate(result);
  });
}

test('D10 preserves private row multiplicity and rejects incompatible classification or policy', async () => {
  const { before, after, capture, sql } = await passingBase(['account', 'missing']);
  sql(`DELETE FROM account; INSERT INTO account VALUES (NULL, '${tokenB}'), (NULL, '${tokenA}'), (NULL, '${tokenA}')`);
  checkVerdict(compareDataRoot(before, await capture(['missing', 'ACCOUNT']), policy()), 'pass');
  const mismatch = compareDataRoot(before, await capture([]), policy());
  assert.deepEqual(mismatch.reasons, ['snapshot-invalid']);
  assert.ok(Object.values(mismatch.counts).every((count) => count === 0));
  for (const bad of [{ sessions: { table: 'account', ids: [] }, children: [] },
    { children: [{ table: 'account', column: 'token', parent: 'session' }] }, { migrationTables: ['account'] }]) {
    const result = compareDataRoot(before, after, { ...policy(), ...bad });
    checkVerdict(result, 'inconclusive', 'policy-invalid');
    checkPrivate(result);
  }
});

test('allows only case-owned inserts and keeps the passing verdict private', async () => {
  const { result, before, after } = await passingBase();
  assert.ok(Object.isFrozen(DATA_ROOT_COMPARE_REASONS));
  assert.deepEqual(result.counts, {
    tablesCompared: 5, rowsCompared: 5, rowsInserted: 3,
    authorizedSessionRows: 1, authorizedChildRows: 2, inventoryEntriesCompared: 1,
  });
  checkPrivate(result);
  const withoutChurn = compareDataRoot(before, after, { ...policy(), allowDatabaseChurn: false });
  checkVerdict(withoutChurn, 'fail', 'inventory-changed');
  assert.deepEqual(withoutChurn.reasons, ['inventory-changed']);
});

for (const [label, statement, reason] of [
  ['edits an old message in place', "UPDATE message SET body = 'edited-private-message' WHERE id = 'old-message-key'", 'row-changed'],
  ['deletes an old row', "DELETE FROM part WHERE id = 'old-part-key'", 'row-deleted'],
  ['adds a message to an old session', "INSERT INTO message VALUES ('foreign-message', 'old-session-key', '', NULL)", 'parent-unauthorized'],
  ['adds an unwitnessed session', "INSERT INTO session VALUES ('unwitnessed')", 'insert-unauthorized'],
  ['inserts into an unruled table', "INSERT INTO auxiliary VALUES (10, 'extra')", 'insert-unauthorized'],
  ['adds an index without touching rows', 'CREATE INDEX body_index ON message(body)', 'schema-changed'],
  ['adds a trigger without touching rows', 'CREATE TRIGGER audit AFTER INSERT ON message BEGIN SELECT 1; END', 'schema-changed'],
  ['adds a view without touching rows', 'CREATE VIEW message_view AS SELECT body FROM message', 'schema-changed'],
  ['inserts a migration record', "INSERT INTO migrations VALUES (2, 'extra')", 'migration-changed'],
  ['edits a migration record', "UPDATE migrations SET checksum = 'changed' WHERE id = 1", 'migration-changed'],
  ['deletes a migration record', 'DELETE FROM migrations', 'migration-changed'],
  ['adds a table', 'CREATE TABLE unexpected (id TEXT PRIMARY KEY)', 'table-added'],
  ['drops a policy table', 'DROP TABLE message', 'table-removed'],
  ['changes a BLOB byte', "UPDATE part SET payload = X'00FF11' WHERE id = 'old-part-key'", 'row-changed'],
  ['replaces NULL with empty text', "UPDATE message SET optional = '' WHERE id = 'old-message-key'", 'row-changed'],
  ['changes the SQLite type of an old value', "UPDATE auxiliary SET value = '9007199254740993'", 'row-changed'],
  ['changes the low bit of a 64-bit integer', 'UPDATE auxiliary SET value = 9007199254740992', 'row-changed'],
]) {
  test(label, async () => {
    const { before, capture, sql } = await passingBase();
    sql(statement);
    const result = compareDataRoot(before, await capture(), policy());
    checkVerdict(result, 'fail', reason, 'inventory-changed');
    if (reason === 'migration-changed') {
      assert.deepEqual(result.reasons, ['inventory-changed', 'migration-changed']);
    }
  });
}

test('an unauthorized message cannot authorize a new part', async () => {
  const { before, capture, sql } = await passingBase();
  sql(`
    INSERT INTO message VALUES ('foreign-message', 'old-session-key', '', NULL);
    INSERT INTO part VALUES ('foreign-part', 'foreign-message', X'12');
  `);
  const result = compareDataRoot(before, await capture(), policy());
  checkVerdict(result, 'fail', 'parent-unauthorized');
  assert.equal(result.counts.rowsInserted, 5);
  assert.equal(result.counts.authorizedChildRows, 2);
});

test('each listed session must be new and an empty witness authorizes zero inserts', async () => {
  const { before, after } = await passingBase();
  for (const id of ['absent-session', 'old-session-key']) {
    checkVerdict(compareDataRoot(before, after, policy([sessionId, id])), 'fail', 'session-missing');
  }
  checkVerdict(compareDataRoot(before, after, policy([])), 'fail', 'insert-unauthorized');
  checkVerdict(compareDataRoot(before, before, policy([])), 'pass');
});

test('authorizes BLOB keys by byte content and keeps numeric links type-sensitive', async () => {
  const { capture, sql } = dataRoot();
  sql(`
    CREATE TABLE root_rows (id BLOB PRIMARY KEY);
    CREATE TABLE child_rows (id INTEGER PRIMARY KEY, parent_ref);
    CREATE TABLE leaf_rows (id TEXT PRIMARY KEY, parent_ref);
  `);
  const before = await capture();
  const rules = {
    sessions: { table: 'root_rows', ids: [Buffer.from([0, 255])] },
    children: [
      { table: 'child_rows', column: 'parent_ref', parent: 'root_rows' },
      { table: 'leaf_rows', column: 'parent_ref', parent: 'child_rows' },
    ],
    migrationTables: [],
    allowDatabaseChurn: true,
  };
  sql(`
    INSERT INTO root_rows VALUES (X'00FF');
    INSERT INTO child_rows VALUES (9007199254740993, X'00FF');
    INSERT INTO leaf_rows VALUES ('leaf', 9007199254740993);
  `);
  checkVerdict(compareDataRoot(before, await capture(), rules), 'pass');
  sql("INSERT INTO leaf_rows VALUES ('wrong type', '9007199254740993')");
  checkVerdict(compareDataRoot(before, await capture(), rules), 'fail', 'parent-unauthorized');
});

test('fails when a capturable database returns a non-ok integrity check', async () => {
  const { before, capture, database } = await passingBase();
  const db = new DatabaseSync(database);
  try {
    // Leave the index b-tree intact while changing the column it should index.
    db.enableDefensive?.(false);
    db.exec(`
      PRAGMA writable_schema = ON;
      UPDATE sqlite_schema SET sql = 'CREATE INDEX message_lookup ON message(session_id)'
        WHERE name = 'message_lookup';
      PRAGMA writable_schema = RESET;
    `);
  } finally {
    db.close();
  }
  const after = await capture();
  assert.match(after.integrityText, /missing from index message_lookup/);
  assert.equal((await capture(['message'])).integrityText, 'failed');
  checkVerdict(compareDataRoot(before, after, policy()), 'fail', 'integrity-failed', 'schema-changed');
});

test('S4c2a rejects an unreadable database before comparison', async () => {
  const { database, capture } = await passingBase();
  await fs.writeFile(database, 'invalid SQLite file', 'utf8');
  await assert.rejects(capture(), { code: 'sqlite-read-failed' });
});

test('replacing auth with same-size bytes fails and keeps both canaries private', async () => {
  const { before, auth, capture } = await passingBase();
  assert.equal(Buffer.byteLength(authBefore), Buffer.byteLength(authAfter));
  await fs.writeFile(auth, authAfter, 'utf8');
  const result = compareDataRoot(before, await capture(), policy());
  checkVerdict(result, 'fail', 'auth-changed');
  checkPrivate(result);
});

test('removing auth fails and its appearance also fails', async () => {
  const { before, after, auth, capture } = await passingBase();
  await fs.unlink(auth);
  const withoutAuth = await capture();
  checkVerdict(compareDataRoot(before, withoutAuth, policy()), 'fail', 'auth-changed');
  checkVerdict(compareDataRoot(withoutAuth, after, policy([])), 'fail', 'auth-changed');
});

test('reports both a historical edit and an auth change without leaking fixture values', async () => {
  const { before, auth, capture, sql } = await passingBase();
  sql("UPDATE message SET body = 'edited-private-message' WHERE id = 'old-message-key'");
  await fs.writeFile(auth, authAfter, 'utf8');
  const result = compareDataRoot(before, await capture(), policy());
  checkVerdict(result, 'fail', 'row-changed', 'auth-changed');
  checkPrivate(result);
});

for (const relativePath of ['nested/opencode.db-wal', 'unexpected-root-file']) {
  test(`rejects ${relativePath} with database churn allowed`, async () => {
    const { before, root, capture } = await passingBase();
    const file = path.join(root, relativePath);
    if (path.dirname(file) !== root) await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, 'fixture content', 'utf8');
    checkVerdict(compareDataRoot(before, await capture(), policy()), 'fail', 'inventory-changed');
  });
}

test('allows both root-level companions to appear and disappear with allowed churn', async () => {
  const { before, database, capture } = await passingBase();
  const writer = new DatabaseSync(database);
  let withWal;
  try {
    writer.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE transient (value);
      DROP TABLE transient;
    `);
    withWal = await capture();
    assert.ok(withWal.inventoryEntries.some(({ path }) => path === 'opencode.db-wal'));
    assert.ok(withWal.inventoryEntries.some(({ path }) => path === 'opencode.db-shm'));
  } finally {
    writer.close();
  }
  const withoutWal = await capture();
  assert.deepEqual(withoutWal.inventoryEntries.map(({ path }) => path), ['opencode.db']);
  checkVerdict(compareDataRoot(before, withWal, policy()), 'pass');
  checkVerdict(compareDataRoot(withWal, withoutWal, policy([])), 'pass');
});

test('compares ordinary file digests even when size and path are unchanged', async () => {
  const { root, capture } = await passingBase();
  const file = path.join(root, 'nested-file-fixture');
  await fs.writeFile(file, 'file A', 'utf8');
  const beforeEdit = await capture();
  await fs.writeFile(file, 'file B', 'utf8');
  const result = compareDataRoot(beforeEdit, await capture(), policy([]));
  assert.deepEqual(result.reasons, ['inventory-changed']);
});

test('rejects malformed or contradictory policies', async () => {
  const { before, after } = await passingBase();
  const invalidPolicies = [
    { ...policy(), extra: true },
    { ...policy(), allowDatabaseChurn: 1 },
    { ...policy(), sessions: { ...policy().sessions, extra: true } },
    { ...policy(), sessions: { table: 'session', ids: [sessionId, sessionId] } },
    { ...policy(), sessions: { table: 'session', ids: [null] } },
    { ...policy(), migrationTables: ['part'] },
    { ...policy(), migrationTables: ['missing_migrations'] },
    { ...policy(), children: [
      { table: 'message', column: 'id', parent: 'part' },
      { table: 'part', column: 'id', parent: 'message' },
    ] },
    { ...policy(), children: [{ table: 'missing', column: 'message_id', parent: 'session' }] },
    { ...policy(), children: [{ table: 'message', column: 'missing_column', parent: 'session' }] },
    { ...policy(), children: [{ table: 'message', column: 'session_id', parent: 'auxiliary' }] },
  ];
  for (const badPolicy of invalidPolicies) {
    const result = compareDataRoot(before, after, badPolicy);
    checkVerdict(result, 'inconclusive', 'policy-invalid');
    assert.deepEqual(result.reasons, ['inventory-changed', 'policy-invalid']);
  }
});

test('validates child columns and declared session keys even on empty tables', async () => {
  const { capture, sql } = dataRoot();
  sql('CREATE TABLE session (id TEXT PRIMARY KEY); CREATE TABLE message (session_id TEXT)');
  const before = await capture();
  const emptyCase = {
    ...policy([]),
    children: [{ table: 'message', column: 'session_id', parent: 'session' }],
    migrationTables: [],
  };
  checkVerdict(compareDataRoot(before, before, emptyCase), 'pass');
  checkVerdict(compareDataRoot(before, before, {
    ...emptyCase, children: [{ table: 'message', column: 'wrong', parent: 'session' }],
  }), 'inconclusive', 'policy-invalid');
  checkVerdict(compareDataRoot(before, before, {
    ...emptyCase, sessions: { table: 'message', ids: [] }, children: [],
  }), 'inconclusive', 'policy-invalid');
});

test('rejects forged snapshots and still checks auth with a malformed policy and valid snapshots', async () => {
  const { before, after, auth, capture } = await passingBase();
  const forged = Object.create(Object.getPrototypeOf(before));
  checkVerdict(compareDataRoot(forged, after, policy()), 'inconclusive', 'snapshot-invalid');
  await fs.writeFile(auth, authAfter, 'utf8');
  checkVerdict(compareDataRoot(before, await capture(), null), 'inconclusive', 'policy-invalid', 'auth-changed');
});

test('allows two absent databases only for a zero-insert case and rejects a database appearing', async () => {
  const fixture = dataRoot();
  const before = await fixture.capture();
  const empty = await fixture.capture();
  checkVerdict(compareDataRoot(before, empty, policy([])), 'pass');
  checkVerdict(compareDataRoot(before, empty, policy()), 'fail', 'integrity-failed', 'session-missing');
  fixture.sql(seed);
  checkVerdict(compareDataRoot(before, await fixture.capture(), policy([])), 'fail', 'integrity-failed', 'inventory-changed');
});

test('compares nullable-key buckets by row multiplicity while allowing reordered identical history', async () => {
  const { capture, sql } = await passingBase();
  sql(`
    CREATE TABLE repeated (id TEXT PRIMARY KEY, value TEXT);
    INSERT INTO repeated VALUES (NULL, 'first'), (NULL, 'second'), (NULL, 'second');
  `);
  const withDuplicates = await capture();
  sql("DELETE FROM repeated; INSERT INTO repeated VALUES (NULL, 'second'), (NULL, 'second'), (NULL, 'first')");
  checkVerdict(compareDataRoot(withDuplicates, await capture(), policy([])), 'pass');
  sql('DELETE FROM repeated WHERE rowid = 1');
  const result = compareDataRoot(withDuplicates, await capture(), policy([]));
  checkVerdict(result, 'fail', 'row-deleted');
  assert.ok(!result.reasons.includes('row-changed'));
});
