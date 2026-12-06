/**
 * Plan_84 D8/D9 require every endpoint change to be explained before the live
 * probe. Advisor run 2026-12-06_221022_plan84-s4c2-comparator-20261206 (r2–r5)
 * calls for full-row and parent checks, independent auth and migration checks,
 * and a churn exception scoped to the root SQLite files.
 * Plan_84 D10 and advisor run 2026-12-06_230354_plan84-s4c3a-policy-20261206
 * (r1) require matching classifications and a separate credential check.
 */
import { isDeepStrictEqual, types } from 'node:util';
import {
  authDigestsMatch, databaseDigestsMatch, hasPrivateTable, isDataRootSnapshot,
  privateTableNamesMatch, privateTableStateMatches,
} from './host-tool-opencode-data-snapshot.mjs';

export const DATA_ROOT_COMPARE_REASONS = Object.freeze([
  'auth-changed',
  'credential-changed',
  'insert-unauthorized',
  'integrity-failed',
  'inventory-changed',
  'migration-changed',
  'parent-unauthorized',
  'policy-invalid',
  'row-changed',
  'row-deleted',
  'schema-changed',
  'session-missing',
  'snapshot-invalid',
  'table-added',
  'table-removed',
]);

const database = 'opencode.db';
const companions = new Set([database + '-wal', database + '-shm']);
const equal = isDeepStrictEqual;
const isName = (value) => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const isKey = (value) => typeof value === 'string' || typeof value === 'bigint' ||
  (typeof value === 'number' && !Number.isNaN(value)) || types.isUint8Array(value);
const hasKey = (keys, value) => keys.some((key) => equal(key, value));

function dataProperty(object, name) {
  const descriptor = Object.getOwnPropertyDescriptor(object, name);
  return descriptor?.value;
}

function record(input, fields) {
  if (input === null || typeof input !== 'object') return undefined;
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  if (Reflect.ownKeys(input).length !== fields.length) return undefined;
  const values = fields.map((field) => dataProperty(input, field));
  if (values.includes(undefined)) return undefined;
  return Object.fromEntries(fields.map((field, index) => [field, values[index]]));
}

function list(input) {
  if (!Array.isArray(input)) return undefined;
  const length = dataProperty(input, 'length');
  if (Reflect.ownKeys(input).length !== length + 1) return undefined;
  const values = Array.from({ length }, (_, index) => dataProperty(input, index));
  return values.includes(undefined) ? undefined : values;
}

function readPolicy(input) {
  const fields = record(input, ['sessions', 'children', 'migrationTables', 'allowDatabaseChurn']);
  if (!fields || typeof fields.allowDatabaseChurn !== 'boolean') return undefined;
  const sessions = record(fields.sessions, ['table', 'ids']);
  if (!sessions || !isName(sessions.table)) return undefined;
  const suppliedIds = list(sessions.ids);
  const children = list(fields.children);
  const migrations = list(fields.migrationTables);
  if (!suppliedIds || !children || !migrations) return undefined;

  const ids = [];
  for (const id of suppliedIds) {
    if (!isKey(id)) return undefined;
    const key = types.isUint8Array(id) ? new Uint8Array(id) : id;
    if (hasKey(ids, key)) return undefined;
    ids.push(key);
  }

  const tables = new Set([sessions.table]);
  for (const name of migrations) {
    if (!isName(name) || tables.has(name)) return undefined;
    tables.add(name);
  }
  const byParent = new Map();
  for (const inputRule of children) {
    const rule = record(inputRule, ['table', 'column', 'parent']);
    if (!rule || !Object.values(rule).every(isName) || tables.has(rule.table)) return undefined;
    tables.add(rule.table);
    if (!byParent.has(rule.parent)) byParent.set(rule.parent, []);
    byParent.get(rule.parent).push(rule);
  }
  // Only rules reachable from the session can authorize rows. This also
  // rejects cycles and parents lacking a rule, regardless of input order.
  const order = [sessions.table];
  const rules = new Map();
  for (const parent of order) {
    for (const rule of byParent.get(parent) ?? []) {
      rules.set(rule.table, rule);
      order.push(rule.table);
    }
  }
  if (rules.size !== children.length) return undefined;
  return {
    sessionTable: sessions.table, ids, migrationTables: new Set(migrations),
    order, rules, tables, allowDatabaseChurn: fields.allowDatabaseChurn,
  };
}

const hasScalarKey = (definition) => definition.primaryKeyColumns.length === 1;
const hasSessionKey = (definition) => definition.hasDeclaredPrimaryKey && hasScalarKey(definition);

function matchesSchema(policy, before, after) {
  const definitions = (name) => [before.getTableDefinition(name), after.getTableDefinition(name)].filter(Boolean);
  // A dropped table must still be a known policy target so the drop is a
  // regression. Both endpoints can lack a schema when no database exists.
  if ([...policy.tables].some((name) => definitions(name).length === 0)) return false;
  if (!definitions(policy.sessionTable).some(hasSessionKey)) return false;
  return [...policy.rules.values()].every(({ table, column, parent }) =>
    definitions(table).some((definition) => definition.columns.includes(column)) &&
    definitions(parent).some(hasScalarKey));
}

function compareRows(left, right, counts) {
  const inserts = [];
  let changed = false;
  let deleted = false;
  counts.rowsCompared += left?.rowCount ?? 0;
  for (const [token, { rows }] of left?.keyedRows ?? []) {
    const current = right?.keyedRows.get(token);
    // SQLite permits repeated nullable keys. Match equal rows first so order
    // within the bucket cannot turn a deletion or insert into a row edit.
    const remaining = current?.rows.slice() ?? [];
    let unmatched = 0;
    for (const row of rows) {
      const index = remaining.findIndex((candidate) => equal(row, candidate));
      if (index < 0) unmatched++;
      else remaining.splice(index, 1);
    }
    if (unmatched && remaining.length) changed = true;
    if (unmatched > remaining.length) deleted = true;
    for (const row of remaining.slice(unmatched)) inserts.push({ key: current.key, row });
  }
  for (const [token, { key, rows }] of right?.keyedRows ?? []) {
    if (left?.keyedRows.has(token)) continue;
    for (const row of rows) inserts.push({ key, row });
  }
  counts.rowsInserted += inserts.length;
  return { changed, deleted, inserts };
}

function checkTables(before, after, tableNames, policy, reasons, counts) {
  const authorized = new Map();
  const order = new Set([...policy.order, ...tableNames]);
  counts.tablesCompared = tableNames.size;
  for (const name of order) {
    const left = before.getTable(name);
    const right = after.getTable(name);
    const { changed, deleted, inserts } = compareRows(left, right, counts);
    if (policy.migrationTables.has(name)) {
      const migrationSchema = (snapshot) => snapshot.schemaEntries.filter(({ tbl_name }) => tbl_name === name);
      if (!left || !right || changed || deleted || inserts.length ||
          !equal(migrationSchema(before), migrationSchema(after))) reasons.add('migration-changed');
      continue;
    }
    if (changed) reasons.add('row-changed');
    if (deleted) reasons.add('row-deleted');

    if (name === policy.sessionTable) {
      const keys = [];
      const definition = after.getTableDefinition(name);
      for (const { key } of inserts) {
        if (definition && hasSessionKey(definition) && hasKey(policy.ids, key[0])) keys.push(key[0]);
        else reasons.add('insert-unauthorized');
      }
      if (policy.ids.some((id) => !hasKey(keys, id))) reasons.add('session-missing');
      counts.authorizedSessionRows += keys.length;
      authorized.set(name, keys);
    } else if (policy.rules.has(name)) {
      const { column, parent } = policy.rules.get(name);
      const parents = authorized.get(parent);
      const keys = [];
      for (const { key, row } of inserts) {
        if (!hasKey(parents, row[column])) {
          reasons.add('parent-unauthorized');
          continue;
        }
        counts.authorizedChildRows++;
        if (key.length === 1 && key[0] !== null) keys.push(key[0]);
      }
      authorized.set(name, keys);
    } else if (inserts.length) {
      reasons.add('insert-unauthorized');
    }
  }
}

function checkInventory(before, after, policy, reasons, counts) {
  const left = new Map(before.inventoryEntries.map((entry) => [entry.path, entry]));
  const right = new Map(after.inventoryEntries.map((entry) => [entry.path, entry]));
  const paths = new Set([...left.keys(), ...right.keys()]);
  counts.inventoryEntriesCompared = paths.size;
  let churn = false;
  for (const path of paths) {
    const oldEntry = left.get(path);
    const newEntry = right.get(path);
    if (equal(oldEntry, newEntry) && databaseDigestsMatch(before, after, path)) continue;
    const fileChurn = oldEntry?.type === 'file' && newEntry?.type === 'file';
    const companionPresence = (!oldEntry && newEntry?.type === 'file') ||
      (!newEntry && oldEntry?.type === 'file');
    if ((path === database && fileChurn) || (companions.has(path) && (fileChurn || companionPresence))) {
      churn = true;
    } else {
      reasons.add('inventory-changed');
    }
  }
  // D8 allows physical churn only after all logical and other inventory checks pass.
  if (churn && (!policy?.allowDatabaseChurn || reasons.size)) reasons.add('inventory-changed');
}

export function compareDataRoot(before, after, casePolicy) {
  const reasons = new Set();
  const counts = {
    tablesCompared: 0, rowsCompared: 0, rowsInserted: 0,
    authorizedSessionRows: 0, authorizedChildRows: 0, inventoryEntriesCompared: 0,
  };
  let policy;
  try {
    policy = readPolicy(casePolicy);
  } catch {
    // A malformed object can throw during validation. Its error stays private.
  }
  if (!policy) reasons.add('policy-invalid');

  const validSnapshots = isDataRootSnapshot(before) && isDataRootSnapshot(after);
  if (policy && validSnapshots && [...policy.tables].some((name) =>
    hasPrivateTable(before, name) || hasPrivateTable(after, name))) reasons.add('policy-invalid');

  // A mismatch can leave one side's private rows in the other's public map.
  if (!validSnapshots || !privateTableNamesMatch(before, after)) {
    reasons.add('snapshot-invalid');
  } else {
    if (!authDigestsMatch(before, after)) reasons.add('auth-changed');
    if (!privateTableStateMatches(before, after)) reasons.add('credential-changed');
    const noDatabase = before.integrityText === null && after.integrityText === null;
    const integrityFailed = noDatabase
      ? policy?.ids.length > 0
      : before.integrityText !== 'ok' || after.integrityText !== 'ok';
    if (integrityFailed) reasons.add('integrity-failed');
    if (!equal(before.schemaEntries, after.schemaEntries)) reasons.add('schema-changed');
    const leftTables = new Set(before.tableNames);
    const rightTables = new Set(after.tableNames);
    if ([...leftTables].some((name) => !rightTables.has(name))) reasons.add('table-removed');
    if ([...rightTables].some((name) => !leftTables.has(name))) reasons.add('table-added');
    if (policy && !noDatabase && !matchesSchema(policy, before, after)) reasons.add('policy-invalid');
    if (!reasons.has('policy-invalid')) {
      if (noDatabase) {
        if (policy.ids.length) reasons.add('session-missing');
      } else {
        checkTables(before, after, new Set([...leftTables, ...rightTables]), policy, reasons, counts);
      }
    }
    checkInventory(before, after, policy, reasons, counts);
  }

  const invalid = reasons.has('policy-invalid') || reasons.has('snapshot-invalid');
  const verdict = invalid ? 'inconclusive' : reasons.size ? 'fail' : 'pass';
  return Object.freeze({
    verdict,
    reasons: Object.freeze(DATA_ROOT_COMPARE_REASONS.filter((reason) => reasons.has(reason))),
    counts: Object.freeze(counts),
  });
}
