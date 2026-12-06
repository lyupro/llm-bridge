/** Tests the Plan_84 D8/D9 snapshot using SQLite fixtures and a Node-only writer. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { authDigestsMatch, isDataRootSnapshot, snapshotDataRoot } from '../../scripts/release-check/host-tool-opencode-data-snapshot.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const writer = fileURLToPath(new URL('./fixtures/host-tool-opencode/wal-writer.mjs', import.meta.url));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const dbName = 'opencode.db';

function fixture() {
  const root = makeTempTree('opencode-data-');
  const scratchParent = makeTempTree('opencode-scratch-');
  return {
    root, scratchParent, database: path.join(root, dbName),
    snapshot: (privateTables = []) => snapshotDataRoot(root, { scratchParent, privateTables }),
  };
}

function setupDatabase(database, sql) {
  const db = new DatabaseSync(database);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

async function sourceFiles(root) {
  const result = {};
  for (const name of (await fs.readdir(root)).sort()) {
    const file = path.join(root, name);
    const { size, mtimeNs } = await fs.lstat(file, { bigint: true });
    result[name] = { size, mtimeNs, bytes: await fs.readFile(file) };
  }
  return result;
}

function fixedReason(code) {
  return (error) => {
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    assert.deepEqual(Object.keys(error), ['code']);
    assert.equal(error.cause, undefined);
    return true;
  };
}

for (const withShm of [true, false]) {
  test(`captures a WAL-only commit ${withShm ? 'with' : 'without'} source SHM and preserves all source files`, async () => {
    const { root, database, scratchParent, snapshot } = fixture();
    execFileSync(process.execPath, [writer, root]);
    if (!withShm) await fs.unlink(database + '-shm');
    const before = await sourceFiles(root);
    assert.ok(before[dbName + '-wal'].size > 0n);
    assert.equal(Object.hasOwn(before, dbName + '-shm'), withShm);

    // Advisor pre-mortem r1. The main file contains the schema and both seeds,
    // so the absence of the third row proves the control missed a commit.
    const controlRoot = makeTempTree('opencode-main-only-');
    const controlPath = path.join(controlRoot, dbName);
    await fs.copyFile(database, controlPath);
    const control = new DatabaseSync(controlPath, { readOnly: true });
    try {
      assert.deepEqual(control.prepare('SELECT id FROM witness ORDER BY id').all().map(({ id }) => id), [1, 2]);
    } finally {
      control.close();
    }

    const captured = await snapshot();
    const table = captured.getTable('witness');
    assert.deepEqual(table.primaryKeyColumns, ['id']);
    assert.deepEqual([...table.keyedRows.values()].map(({ key, rows }) => [key, rows[0].label]), [
      [[1n], 'seed one'], [[2n], 'seed two'], [[3n], 'committed in WAL'],
    ]);
    assert.equal(captured.integrityText, 'ok');
    assert.ok(captured.inventoryEntries.every((entry) => !Object.hasOwn(entry, 'sha256')));
    assert.deepEqual(await sourceFiles(root), before);
    assert.deepEqual(await fs.readdir(scratchParent), []);
  });
}

test('captures exact SQLite values, generated columns and schema definitions', async () => {
  const { database, snapshot } = fixture();
  setupDatabase(database, `
    CREATE TABLE "w""itness" (
      a TEXT, b INTEGER, payload BLOB, note TEXT, optional TEXT,
      echoed TEXT GENERATED ALWAYS AS (note), PRIMARY KEY (b, a)
    ) WITHOUT ROWID;
    CREATE INDEX idx_note ON "w""itness" (note);
    CREATE TRIGGER tr_witness AFTER INSERT ON "w""itness" BEGIN SELECT 1; END;
    CREATE VIEW v_witness AS SELECT note FROM "w""itness";
    CREATE TABLE sequence (id INTEGER PRIMARY KEY AUTOINCREMENT);
    INSERT INTO sequence DEFAULT VALUES;
    INSERT INTO "w""itness" (a, b, payload, note, optional)
      VALUES ('key ', 9007199254740993, X'00FF10', 'last spaces  ', NULL);
  `);
  const captured = await snapshot();
  assert.deepEqual(captured.tableNames, ['sequence', 'w"itness']);
  const table = captured.getTable('w"itness');
  const [{ key, rows: [row] }] = table.keyedRows.values();
  assert.deepEqual(table.primaryKeyColumns, ['b', 'a']);
  assert.deepEqual(key, [9007199254740993n, 'key ']);
  assert.deepEqual(row, {
    a: 'key ', b: 9007199254740993n, payload: new Uint8Array([0, 255, 16]),
    note: 'last spaces  ', optional: null, echoed: 'last spaces  ',
  });
  assert.deepEqual(captured.schemaEntries.map(({ type, name, tbl_name }) => [type, name, tbl_name]), [
    ['index', 'idx_note', 'w"itness'],
    ['table', 'sequence', 'sequence'],
    ['table', 'sqlite_sequence', 'sqlite_sequence'],
    ['table', 'w"itness', 'w"itness'],
    ['trigger', 'tr_witness', 'w"itness'],
    ['view', 'v_witness', 'v_witness'],
  ]);
  assert.equal(captured.schemaEntries[0].sql, 'CREATE INDEX idx_note ON "w""itness" (note)');
  assert.equal(captured.integrityText, 'ok');
  assert.ok(Object.isFrozen(captured.schemaEntries[0]));
  assert.ok(Object.isFrozen(captured.tableNames));
  row.payload[0] = 99;
  key[0] = 1n;
  table.keyedRows.clear();
  const [recaptured] = captured.getTable('w"itness').keyedRows.values();
  assert.deepEqual(recaptured.key, [9007199254740993n, 'key ']);
  assert.deepEqual(recaptured.rows[0].payload, new Uint8Array([0, 255, 16]));
});

test('uses an unshadowed rowid and retains every row when a declared key contains NULL', async () => {
  const { database, snapshot } = fixture();
  setupDatabase(database, `
    CREATE TABLE no_key (rowid TEXT, note TEXT);
    INSERT INTO no_key (_rowid_, rowid, note) VALUES (9007199254740993, 'declared column', 'data');
    CREATE TABLE nullable_key (a TEXT, b TEXT, PRIMARY KEY (a, b));
    INSERT INTO nullable_key (a, b) VALUES (NULL, 'same'), (NULL, 'same');
  `);
  const captured = await snapshot();
  const implicit = captured.getTable('no_key');
  assert.deepEqual(implicit.primaryKeyColumns, ['_rowid_']);
  assert.deepEqual([...implicit.keyedRows.values()], [
    { key: [9007199254740993n], rows: [{ rowid: 'declared column', note: 'data' }] },
  ]);
  assert.deepEqual([...captured.getTable('nullable_key').keyedRows.values()], [
    { key: [null, 'same'], rows: [{ a: null, b: 'same' }, { a: null, b: 'same' }] },
  ]);
  assert.deepEqual(captured.toSafeSummary().rowsPerTable, [1, 2]);
});

test('exposes immutable table definitions and recognizes only original snapshot handles', async () => {
  const { database, snapshot } = fixture();
  setupDatabase(database, `
    CREATE TABLE declared (id TEXT PRIMARY KEY, source TEXT,
      echoed TEXT GENERATED ALWAYS AS (source));
    CREATE TABLE implicit (note TEXT);
  `);
  const captured = await snapshot();
  assert.equal(isDataRootSnapshot(captured), true);
  assert.equal(isDataRootSnapshot(Object.create(Object.getPrototypeOf(captured))), false);
  assert.deepEqual(captured.getTableDefinition('declared'), {
    columns: ['id', 'source', 'echoed'], primaryKeyColumns: ['id'], hasDeclaredPrimaryKey: true,
  });
  const implicit = captured.getTableDefinition('implicit');
  assert.deepEqual(implicit, {
    columns: ['note'], primaryKeyColumns: ['rowid'], hasDeclaredPrimaryKey: false,
  });
  assert.ok(Object.isFrozen(implicit));
  assert.ok(Object.isFrozen(implicit.columns));
  assert.ok(Object.isFrozen(implicit.primaryKeyColumns));
  assert.equal(captured.getTableDefinition('missing'), undefined);
});

test('inventories nested paths in lexical order and treats a nested WAL name as an ordinary file', async () => {
  const { root, database, snapshot } = fixture();
  setupDatabase(database, 'CREATE TABLE sample (n INTEGER)');
  const folder = path.join(root, 'nested');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'opencode.db-wal'), 'ordinary fixture', 'utf8');
  await fs.writeFile(path.join(root, 'z.txt'), 'last', 'utf8');
  const captured = await snapshot();
  const expectedFiles = [
    ['nested/opencode.db-wal', 'ordinary fixture'],
    ['z.txt', 'last'],
  ];
  const [nested, ordinary] = expectedFiles.map(([file, bytes]) => ({
    path: file, type: 'file', size: Buffer.byteLength(bytes), sha256: digest(bytes),
  }));
  assert.deepEqual(captured.inventoryEntries, [
    { path: 'nested', type: 'directory', size: (await fs.lstat(folder)).size },
    nested, { path: dbName, type: 'file', size: (await fs.lstat(database)).size }, ordinary,
  ]);
  assert.ok(Object.isFrozen(captured.inventoryEntries));
  assert.ok(Object.isFrozen(captured.inventoryEntries[0]));
});

test('captures an empty data root without creating a database or scratch directory', async () => {
  const { root, scratchParent, snapshot } = fixture();
  const captured = await snapshot();
  assert.deepEqual(captured.inventoryEntries, []);
  assert.deepEqual(captured.schemaEntries, []);
  assert.deepEqual(captured.tableNames, []);
  assert.equal(captured.integrityText, null);
  assert.deepEqual(captured.toSafeSummary(), { files: 0, tables: 0, rowsPerTable: [], authPresent: false });
  assert.deepEqual(await fs.readdir(root), []);
  assert.deepEqual(await fs.readdir(scratchParent), []);
});

test('rejects a symbolic link or junction under the data root (skips only if platform refuses link creation)', async (t) => {
  const { root, scratchParent, snapshot } = fixture();
  try {
    await fs.symlink(scratchParent, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
    t.skip(`Platform refused link creation (${error.code})`);
    return;
  }
  await assert.rejects(snapshot(), fixedReason('link-refused'));
});

test('refuses a directory entry marked as reparse even when lstat sees a regular file', async (t) => {
  const { root, snapshot } = fixture();
  const file = path.join(root, 'marked');
  await fs.writeFile(file, 'fixture', 'utf8');
  assert.ok((await fs.lstat(file)).isFile());
  const readdir = fs.readdir;
  t.mock.method(fs, 'readdir', (dir, options) => {
    if (dir === root && options?.withFileTypes) return [{ name: 'marked', isSymbolicLink: () => true }];
    return readdir(dir, options);
  });
  await assert.rejects(snapshot(), fixedReason('link-refused'));
});

test('keeps auth bytes and fingerprints private throughout success and failure', async (t) => {
  const { root, database, scratchParent, snapshot } = fixture();
  const canary = 'synthetic auth canary A';
  const other = 'synthetic auth canary B';
  const auth = path.join(root, 'auth.json');
  const secrets = [canary, digest(canary), other, digest(other)];
  const checkPrivate = (value) => {
    for (const text of [JSON.stringify(value), inspect(value, { showHidden: true, depth: null })]) {
      for (const secret of secrets) assert.ok(!text.includes(secret), 'auth leaked into diagnostics');
    }
  };

  const savedRemove = fs.rm;
  const stagedContents = [];
  t.mock.method(fs, 'rm', async (dir, options) => {
    if (path.dirname(dir) === scratchParent) {
      stagedContents.push(await fs.readdir(dir, { recursive: true }));
    }
    return savedRemove(dir, options);
  });
  setupDatabase(database, 'CREATE TABLE sample (value TEXT)');
  const absent = await snapshot();
  assert.equal(absent.authPresent, false);
  assert.equal(authDigestsMatch(absent, await snapshot()), true);
  await fs.writeFile(auth, canary, 'utf8');
  const original = await sourceFiles(root);
  const before = await snapshot();
  assert.deepEqual(await sourceFiles(root), original);
  assert.equal(before.authPresent, true);
  assert.deepEqual(before.inventoryEntries.map(({ path }) => path), [dbName]);
  assert.deepEqual(before.toSafeSummary(), { files: 1, tables: 1, rowsPerTable: [0], authPresent: true });
  assert.deepEqual(Reflect.ownKeys(before), []);
  checkPrivate(before);
  checkPrivate(before.toSafeSummary());
  assert.equal(authDigestsMatch(before, await snapshot()), true);
  assert.equal(authDigestsMatch(before, absent), false);

  assert.equal(Buffer.byteLength(other), Buffer.byteLength(canary));
  await fs.writeFile(auth, other, 'utf8');
  const changed = await snapshot();
  assert.equal(authDigestsMatch(before, changed), false);
  checkPrivate(changed);
  checkPrivate(changed.toSafeSummary());
  await fs.writeFile(database, 'invalid SQLite file', 'utf8');
  await assert.rejects(snapshot(), (error) => {
    checkPrivate(error);
    return fixedReason('sqlite-read-failed')(error);
  });
  assert.deepEqual(stagedContents, Array.from({ length: 6 }, () => [dbName]));
  assert.deepEqual(await fs.readdir(scratchParent), []);
});

test('refuses an alias that could stage auth as the database (skips only if platform refuses hardlink creation)', async (t) => {
  const { root, database, scratchParent, snapshot } = fixture();
  const auth = path.join(root, 'auth.json');
  await fs.writeFile(auth, 'synthetic auth hardlink canary', 'utf8');
  try {
    await fs.link(auth, database);
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
    t.skip(`Platform refused hardlink creation (${error.code})`);
    return;
  }
  await assert.rejects(snapshot(), fixedReason('link-refused'));
  assert.deepEqual(await fs.readdir(scratchParent), []);
});

test('refuses a scratch parent under the data root before creating scratch', async () => {
  const { root, database } = fixture();
  setupDatabase(database, 'CREATE TABLE sample (n INTEGER)');
  const before = await sourceFiles(root);
  await assert.rejects(snapshotDataRoot(root, { scratchParent: root, privateTables: [] }), fixedReason('scratch-inside-source'));
  assert.deepEqual(await sourceFiles(root), before);
});

test('rejects observed source instability and still cleans scratch', async (t) => {
  const { database, scratchParent, snapshot } = fixture();
  setupDatabase(database, 'CREATE TABLE sample (n INTEGER)');
  const makeScratch = fs.mkdtemp;
  t.mock.method(fs, 'mkdtemp', async (prefix) => {
    await fs.utimes(database, new Date(0), new Date(0));
    return makeScratch(prefix);
  });
  await assert.rejects(snapshot(), fixedReason('unstable-source'));
  assert.deepEqual(await fs.readdir(scratchParent), []);
});

test('D10 keeps classified rows and SQLite digests private in capture and errors', async (t) => {
  const { database, snapshot } = fixture();
  const canary = 'synthetic account token A';
  setupDatabase(database, `
    CREATE TABLE account (id INTEGER PRIMARY KEY, token TEXT);
    INSERT INTO account VALUES (1, '${canary}');
    CREATE TABLE visible (id INTEGER PRIMARY KEY);
  `);
  const captured = await snapshot(['ACCOUNT']);
  assert.deepEqual(captured.tableNames, ['visible']);
  assert.equal(captured.getTable('account'), undefined);
  assert.ok(captured.schemaEntries.some(({ name }) => name === 'account'));
  assert.deepEqual(captured.toSafeSummary(), { files: 1, tables: 1, rowsPerTable: [0], authPresent: false });
  const checkPrivate = (value) => {
    for (const text of [JSON.stringify(value), inspect(value, { showHidden: true, depth: null })]) {
      assert.doesNotMatch(text ?? '', /[a-f0-9]{64}/i);
      assert.ok(!text?.includes(canary), 'account token leaked into diagnostics');
    }
  };
  for (const value of [captured, captured.getTable('account'), captured.tableNames,
    captured.toSafeSummary(), captured.inventoryEntries, captured.schemaEntries]) checkPrivate(value);
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.endsWith('FROM main."account"')) throw new Error(canary);
    return prepare.call(this, sql);
  });
  await assert.rejects(snapshot(['account']), (error) => {
    checkPrivate(error);
    return fixedReason('sqlite-read-failed')(error);
  });
});

test('rejects invalid private table classifications before inspecting the root', async (t) => {
  const { root, scratchParent } = fixture();
  const stat = t.mock.method(fs, 'lstat', () => { throw new Error('unexpected filesystem access'); });
  for (const privateTables of [undefined, null, 'account', [null], [''], ['bad\0name'], Array(1)]) {
    await assert.rejects(snapshotDataRoot(root, { scratchParent, privateTables }), fixedReason('invalid-private-tables'));
  }
  assert.equal(stat.mock.callCount(), 0);
});

test('rejects a staged copy that hashes differently from the inventory', async (t) => {
  const { database, scratchParent, snapshot } = fixture();
  setupDatabase(database, 'CREATE TABLE sample (n INTEGER)');
  const stat = fs.lstat;
  let sourceStats = 0;
  let original;
  t.mock.method(fs, 'lstat', async (file, options) => {
    if (file !== database) return stat(file, options);
    if (++sourceStats === 3) {
      original = await stat(file, options);
      await fs.writeFile(file, 'changed during staging', 'utf8');
    }
    // Simulate a source whose metadata check missed a concurrent edit.
    return original ?? stat(file, options);
  });
  await assert.rejects(snapshot(), fixedReason('copy-mismatch'));
  assert.deepEqual(await fs.readdir(scratchParent), []);
});

test('rejects a successful database read when scratch removal fails', async (t) => {
  const { database, scratchParent, snapshot } = fixture();
  setupDatabase(database, 'CREATE TABLE sample (n INTEGER)');
  const remove = fs.rm;
  t.mock.method(fs, 'rm', async (dir, options) => {
    // Leave the actual test tree clean while simulating a failed removal.
    await remove(dir, options);
    if (path.dirname(dir) === scratchParent) throw new Error('forced removal failure');
  });
  await assert.rejects(snapshot(), fixedReason('cleanup-failed'));
  assert.deepEqual(await fs.readdir(scratchParent), []);
});
