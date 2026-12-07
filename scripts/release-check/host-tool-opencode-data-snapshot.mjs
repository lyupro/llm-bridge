/**
 * Captures one quiet Plan_84 D8/D9 data root. Advisor run
 * 2026-12-06_221022_plan84-s4c2-comparator-20261206 (r1, r4, r5) requires reading
 * original bytes only and staging the SQLite family before opening it.
 * Plan_84 D10 and advisor run 2026-12-06_230354_plan84-s4c3a-policy-20261206
 * (r1) keep credential rows and SQLite file digests private from capture.
 */
import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { AppendLogSnapshotError, captureDeclaredLog, compareAppendLogs, declareAppendLogs } from './host-tool-opencode-data-log.mjs';

const databaseNames = ['opencode.db', 'opencode.db-wal', 'opencode.db-shm'];
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const snapshots = new WeakMap();
const windows = process.platform === 'win32';
const rootName = (name) => windows ? name.toLowerCase() : name;
// SQLite folds ASCII letters in identifiers, including quoted names.
const tableName = (name) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

class SnapshotError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

class DataRootSnapshot {
  get inventoryEntries() { return snapshots.get(this).inventoryEntries; }
  get schemaEntries() { return snapshots.get(this).schemaEntries; }
  get tableNames() { return snapshots.get(this).tableNames; }
  get integrityText() { return snapshots.get(this).integrityText; }
  get authPresent() { return snapshots.get(this).authDigest !== null; }

  // S4c2b validates policy columns even when the table has no rows.
  getTableDefinition(name) {
    return snapshots.get(this).tables.get(name)?.definition;
  }

  // Maps and BLOBs are mutable in JavaScript. Give callers detached copies.
  getTable(name) {
    const table = snapshots.get(this).tables.get(name);
    if (!table) return undefined;
    const { definition, keyedRows, rowCount } = table;
    return structuredClone({ primaryKeyColumns: definition.primaryKeyColumns, keyedRows, rowCount });
  }

  toSafeSummary() {
    const data = snapshots.get(this);
    return {
      files: data.inventoryEntries.filter(({ type }) => type === 'file').length,
      tables: data.tableNames.length,
      // Use tableNames order so the summary can contain counts without names.
      rowsPerTable: data.tableNames.map((name) => data.tables.get(name).rowCount),
      authPresent: this.authPresent,
    };
  }
}

export function isDataRootSnapshot(value) {
  return snapshots.has(value);
}

// S4c2b needs equality, including two absent credentials, without exporting either digest.
export function authDigestsMatch(before, after) {
  const left = snapshots.get(before);
  const right = snapshots.get(after);
  if (!left || !right) throw new SnapshotError('invalid-snapshot');
  return left.authDigest === right.authDigest;
}

export function hasPrivateTable(snapshot, name) {
  return snapshots.get(snapshot).privateTables.has(tableName(name));
}

export function privateTableNamesMatch(before, after) {
  const left = snapshots.get(before).privateTables;
  const right = snapshots.get(after).privateTables;
  return left.size === right.size && [...left.keys()].every((name) => right.has(name));
}

export function privateTableStateMatches(before, after) {
  const left = snapshots.get(before).privateTables;
  const right = snapshots.get(after).privateTables;
  return left.size === right.size && [...left].every(([name, digest]) => right.get(name) === digest);
}

export function databaseDigestsMatch(before, after, path) {
  const name = rootName(path);
  return snapshots.get(before).databaseDigests.get(name) === snapshots.get(after).databaseDigests.get(name);
}

export function compareSnapshotLogs(before, after, validate) {
  return compareAppendLogs(snapshots.get(before).appendLogs, snapshots.get(after).appendLogs, validate);
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { flags: readFlags })) hash.update(chunk);
  return hash.digest('hex');
}

async function sourceStat(file) {
  let stat;
  try {
    stat = await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new SnapshotError('link-refused');
  return stat;
}

async function assertUnchanged(file, before) {
  const after = await sourceStat(file);
  if (!before && !after) return;
  if (!before || !after || before.dev !== after.dev || before.ino !== after.ino ||
      before.mode !== after.mode || before.nlink !== after.nlink || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new SnapshotError('unstable-source');
  }
}

function entryType(stat) {
  if (stat.isFile()) return 'file';
  if (stat.isDirectory()) return 'directory';
  if (stat.isBlockDevice()) return 'block-device';
  if (stat.isCharacterDevice()) return 'character-device';
  if (stat.isFIFO()) return 'fifo';
  if (stat.isSocket()) return 'socket';
  throw new SnapshotError('unsupported-entry');
}

async function inventory(root, appendLogs) {
  const entries = [];
  const database = new Map();
  let authDigest = null;
  const initialRoot = await sourceStat(root);
  if (!initialRoot?.isDirectory()) throw new SnapshotError('invalid-root');

  // On Windows libuv maps FILE_ATTRIBUTE_REPARSE_POINT to a link in directory
  // listings. lstat alone can fall back to regular stats for unrecognized tags.
  if (windows && path.dirname(root) !== root) {
    const siblings = await fs.readdir(path.dirname(root), { withFileTypes: true });
    const name = rootName(path.basename(root));
    if (siblings.some((entry) => rootName(entry.name) === name && entry.isSymbolicLink())) {
      throw new SnapshotError('link-refused');
    }
  }

  async function walk(directory, prefix) {
    const children = await fs.readdir(directory, { withFileTypes: true });
    for (const child of children) {
      if (child.isSymbolicLink()) throw new SnapshotError('link-refused');
      const file = path.join(directory, child.name);
      const relative = prefix + child.name;
      const stat = await sourceStat(file);
      if (!stat) throw new SnapshotError('unstable-source');
      const name = prefix === '' ? rootName(child.name) : null;
      const isAuth = name === 'auth.json';
      if (await captureDeclaredLog(appendLogs, relative, file, stat)) {
        entries.push(Object.freeze({ path: relative, type: 'file', size: Number(stat.size) }));
      } else if (isAuth) {
        if (!stat.isFile()) throw new SnapshotError('unsupported-entry');
        // A second name for the credential could put its digest in the inventory
        // or its bytes in scratch. D8 permits only the private fingerprint.
        if (stat.nlink !== 1n) throw new SnapshotError('link-refused');
        if (authDigest !== null) throw new SnapshotError('unstable-source');
        authDigest = await hashFile(file);
      } else {
        const type = entryType(stat);
        const entry = { path: relative, type, size: Number(stat.size) };
        const isDatabase = databaseNames.includes(name);
        let digest;
        if (type === 'directory') {
          await walk(file, relative + '/');
        } else if (type === 'file') {
          digest = await hashFile(file);
          if (!isDatabase) entry.sha256 = digest;
        }
        entries.push(Object.freeze(entry));
        if (isDatabase) {
          if (database.has(name)) throw new SnapshotError('unstable-source');
          database.set(name, { file, stat, digest });
        }
      }
      await assertUnchanged(file, stat);
    }
  }

  await walk(root, '');
  await assertUnchanged(root, initialRoot);
  entries.sort((a, b) => {
    if (a.path === b.path) return 0;
    return a.path < b.path ? -1 : 1;
  });
  return { entries: Object.freeze(entries), database, authDigest, initialRoot };
}

async function stageDatabase(root, scratch, files) {
  for (const name of databaseNames) {
    const source = files.get(name);
    if (!source) continue;
    if (!source.stat.isFile()) throw new SnapshotError('unsupported-entry');
    await assertUnchanged(source.file, source.stat);
    const copy = path.join(scratch, name);
    await pipeline(
      createReadStream(source.file, { flags: readFlags }),
      createWriteStream(copy, { flags: 'wx', mode: 0o600 }),
    );
    const digest = await hashFile(copy);
    await assertUnchanged(source.file, source.stat);
    if (digest !== source.digest) throw new SnapshotError('copy-mismatch');
  }

  // Detect a companion appearing or disappearing while another member is copied.
  for (const name of databaseNames) {
    const source = files.get(name);
    await assertUnchanged(source?.file ?? path.join(root, name), source?.stat);
  }
}

const quoteIdentifier = (name) => '"' + name.replaceAll('"', '""') + '"';

function readRows(db, sql) {
  const statement = db.prepare(sql);
  statement.setReadBigInts(true);
  return statement.all();
}

function keyToken(key, preserveSignedZero = false) {
  // JSON encodes the tuple boundaries. Tag each value so e.g. TEXT "1" and
  // INTEGER 1 remain distinct in databases that use flexible typing.
  return JSON.stringify(key.map((value) => {
    if (value instanceof Uint8Array) return ['blob', Buffer.from(value).toString('hex')];
    if (value === null) return ['null'];
    return [typeof value, preserveSignedZero && Object.is(value, -0) ? '-0' : String(value)];
  }));
}

function fingerprintRows(rows, primaryKeyColumns, columns) {
  const orderedColumns = [...primaryKeyColumns, ...columns];
  const tokens = rows.map((row) => keyToken(orderedColumns.map((column) => row[column]), true));
  // The key prefixes order the rows. Full tuples break ties between nullable
  // keys, and every duplicate is hashed. JSON escapes the newline separator.
  const hash = createHash('sha256');
  for (const token of tokens.sort()) hash.update(token + '\n');
  return hash.digest('hex');
}

function readTable(db, name, isPrivate) {
  const table = quoteIdentifier(name);
  const primaryKeyColumns = readRows(db, `PRAGMA main.table_info(${table})`)
    .filter(({ pk }) => pk > 0n)
    .sort((a, b) => Number(a.pk - b.pk))
    .map(({ name }) => name);
  // table_info omits generated and hidden columns. Include their values as well.
  const columns = readRows(db, `PRAGMA main.table_xinfo(${table})`).map(({ name }) => name);
  const columnNames = new Set(columns.map((name) => name.toLowerCase()));
  let rowId;
  if (primaryKeyColumns.length === 0) {
    rowId = ['rowid', '_rowid_', 'oid'].find((name) => !columnNames.has(name));
    if (!rowId) throw new SnapshotError('sqlite-rowid-unavailable');
    primaryKeyColumns.push(rowId);
  }
  const projection = columns.map((column) => {
    const identifier = quoteIdentifier(column);
    if (!isPrivate) return identifier;
    // Keep distinct SQLite TEXT bytes distinct even if UTF decoding would
    // replace them with the same character. BLOBs retain their own type tag.
    return `CASE typeof(${identifier}) WHEN 'text' THEN hex(CAST(${identifier} AS BLOB)) ELSE ${identifier} END AS ${identifier}`;
  });
  // SQLite can report the rowid's canonical name even when read through an alias.
  if (rowId) projection.unshift(`${quoteIdentifier(rowId)} AS ${quoteIdentifier(rowId)}`);
  const rows = readRows(db, `SELECT ${projection.join(', ')} FROM main.${table}`);
  if (isPrivate) return fingerprintRows(rows, primaryKeyColumns, columns);
  const keyedRows = new Map();
  for (const row of rows) {
    const key = primaryKeyColumns.map((column) => row[column]);
    if (rowId) delete row[rowId];
    const token = keyToken(key);
    if (!keyedRows.has(token)) keyedRows.set(token, { key, rows: [] });
    // SQLite permits duplicate declared keys containing NULL in ordinary tables.
    keyedRows.get(token).rows.push(row);
  }
  const definition = Object.freeze({
    columns: Object.freeze(columns),
    primaryKeyColumns: Object.freeze(primaryKeyColumns),
    hasDeclaredPrimaryKey: rowId === undefined,
  });
  return { definition, keyedRows, rowCount: rows.length };
}

function readDatabase(db, privateTables) {
  const schemaEntries = readRows(db, 'SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name');
  const tables = new Map();
  for (const entry of schemaEntries) {
    if (entry.type === 'table') {
      const name = tableName(entry.name);
      if (privateTables.has(name)) privateTables.set(name, readTable(db, entry.name, true));
      else if (!name.startsWith('sqlite_')) tables.set(entry.name, readTable(db, entry.name, false));
    }
    Object.freeze(entry);
  }
  const integrityText = readRows(db, 'PRAGMA main.integrity_check').map(({ integrity_check }) => integrity_check).join('\n');
  // SQLite integrity diagnostics can identify individual private rowids.
  const hasPrivateRows = [...privateTables.values()].some((digest) => digest !== null);
  const safeIntegrity = hasPrivateRows && integrityText !== 'ok' ? 'failed' : integrityText;
  return { schemaEntries: Object.freeze(schemaEntries), tables, integrityText: safeIntegrity };
}

/**
 * The caller supplies a quiet root and an existing, per-user scratch parent.
 * The SQLite connection sees only the staged files, even if it rebuilds SHM.
 */
export async function snapshotDataRoot(root, options) {
  let db;
  let scratch;
  let phase = 'invalid-private-tables';
  try {
    const names = options?.privateTables;
    if (!Array.isArray(names)) throw new SnapshotError(phase);
    const privateTables = new Map();
    for (let index = 0; index < names.length; index++) {
      const name = Object.getOwnPropertyDescriptor(names, index)?.value;
      if (typeof name !== 'string' || name.length === 0 || name.includes('\0')) throw new SnapshotError(phase);
      privateTables.set(tableName(name), null);
    }
    const appendLogs = declareAppendLogs(options?.appendLogs, ['auth.json', ...databaseNames]);
    phase = 'inventory-failed';
    const scratchParent = options?.scratchParent;
    if (typeof root !== 'string' || !root || typeof scratchParent !== 'string' || !scratchParent) {
      throw new SnapshotError('invalid-arguments');
    }
    root = path.resolve(root);
    const { entries, database, authDigest, initialRoot } = await inventory(root, appendLogs);
    let data = { schemaEntries: Object.freeze([]), tables: new Map(), integrityText: null };
    if (database.has(databaseNames[0])) {
      phase = 'scratch-create-failed';
      const realRoot = await fs.realpath(root);
      const parent = await fs.realpath(scratchParent);
      const relative = path.relative(realRoot, parent);
      const outside = path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
      if (!outside) throw new SnapshotError('scratch-inside-source');
      scratch = await fs.mkdtemp(path.join(parent, 'opencode-snapshot-'));
      phase = 'unstable-source';
      await stageDatabase(root, scratch, database);
      await assertUnchanged(root, initialRoot);
      phase = 'sqlite-open-failed';
      db = new DatabaseSync(path.join(scratch, databaseNames[0]), { readOnly: true });
      phase = 'sqlite-read-failed';
      data = readDatabase(db, privateTables);
    }

    const snapshot = Object.freeze(new DataRootSnapshot());
    snapshots.set(snapshot, {
      ...data,
      inventoryEntries: entries,
      tableNames: Object.freeze([...data.tables.keys()]),
      authDigest,
      appendLogs,
      privateTables,
      databaseDigests: new Map([...database].map(([name, { digest }]) => [name, digest])),
    });
    return snapshot;
  } catch (error) {
    // Native errors can include SQL or paths. D8 diagnostics carry only a reason.
    if (error instanceof SnapshotError || error instanceof AppendLogSnapshotError) throw error;
    throw new SnapshotError(phase);
  } finally {
    try {
      db?.close();
    } catch {
      throw new SnapshotError('cleanup-failed');
    } finally {
      if (scratch) {
        try {
          await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          throw new SnapshotError('cleanup-failed');
        }
      }
    }
  }
}
