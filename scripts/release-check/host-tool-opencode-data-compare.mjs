/**
 * Plan_84 D8/D9 require every endpoint change to be explained before the live
 * probe. Advisor run 2026-12-06_221022_plan84-s4c2-comparator-20261206 (r2–r5)
 * calls for full-row and parent checks, independent auth and migration checks,
 * and a churn exception scoped to the root SQLite files.
 * Plan_84 D10 and advisor run 2026-12-06_230354_plan84-s4c3a-policy-20261206
 * (r1) require matching classifications and a separate credential check.
 */
import { isDeepStrictEqual } from 'node:util';
import {
  hasDeclaredScalarKey, hasKey, matchesPolicySchema, policyUsesPrivateTable, readPolicy, REFERENCE_SELECTORS,
} from './host-tool-opencode-data-policy.mjs';
import {
  authDigestsMatch, compareSnapshotLogs, databaseDigestsMatch, isDataRootSnapshot,
  privateTableNamesMatch, privateTableStateMatches,
} from './host-tool-opencode-data-snapshot.mjs';

export const DATA_ROOT_COMPARE_REASONS = Object.freeze([
  'auth-changed',
  'credential-changed',
  'insert-unauthorized',
  'integrity-failed',
  'inventory-changed',
  'log-changed',
  'log-record-unauthorized',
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

function authorizeInserts(rule, inserts, definition, authorized, reasons, counts) {
  let matches;
  let counter;
  let rejection = 'insert-unauthorized';
  switch (rule.kind) {
    case 'session':
      matches = ({ key }) => definition && hasDeclaredScalarKey(definition) && rule.allows(key[0]);
      counter = 'authorizedSessionRows';
      break;
    case 'value':
      matches = ({ row }) => hasKey(rule.tuples, rule.columns.map((column) => row[column]));
      counter = 'authorizedValueRows';
      break;
    case 'child': {
      const parents = authorized.get(rule.from).filter(({ key }) => key.length === 1 && key[0] !== null);
      // Plan_84 S4c3b2 requires every link to agree with the parent selected by the key.
      matches = ({ row }) => parents.some(({ key, row: parent }) =>
        equal(key[0], row[rule.column]) &&
        rule.consistent.every(([childColumn, parentColumn]) => equal(row[childColumn], parent[parentColumn])));
      counter = 'authorizedChildRows';
      rejection = 'parent-unauthorized';
      break;
    }
    case 'reference': {
      const select = REFERENCE_SELECTORS[rule.selector];
      const keys = authorized.get(rule.from).flatMap(({ row }) =>
        rule.columns.flatMap((column) => Object.hasOwn(row, column) ? select(row[column]) : []));
      matches = ({ key }) => definition && hasDeclaredScalarKey(definition) && hasKey(keys, key[0]);
      counter = 'authorizedReferenceRows';
      rejection = 'parent-unauthorized';
      break;
    }
  }
  const accepted = inserts.filter(matches);
  if (accepted.length !== inserts.length) reasons.add(rejection);
  if (rule.kind === 'session' && rule.hasMissingWitness(accepted.map(({ key }) => key[0]))) {
    reasons.add('session-missing');
  }
  counts[counter] += accepted.length;
  authorized.set(rule.table, accepted);
}

function checkTables(before, after, tableNames, policy, reasons, counts) {
  // Plan_84 D10 and advisor r3 restrict authority to accepted inserts. The
  // graph visits each source first, so old or rejected rows cannot carry keys.
  const authorized = new Map();
  const rules = new Map(policy.orderedRules.map((rule) => [rule.table, rule]));
  const order = new Set([...rules.keys(), ...tableNames]);
  counts.tablesCompared = tableNames.size;
  for (const name of order) {
    const left = before.getTable(name);
    const right = after.getTable(name);
    const { changed, deleted, inserts } = compareRows(left, right, counts);
    if (policy.migrationTables.includes(name)) {
      const migrationSchema = (snapshot) => snapshot.schemaEntries.filter(({ tbl_name }) => tbl_name === name);
      if (!left || !right || changed || deleted || inserts.length ||
          !equal(migrationSchema(before), migrationSchema(after))) reasons.add('migration-changed');
      continue;
    }
    if (changed) reasons.add('row-changed');
    if (deleted) reasons.add('row-deleted');

    const rule = rules.get(name);
    if (rule) authorizeInserts(rule, inserts, after.getTableDefinition(name), authorized, reasons, counts);
    else if (inserts.length) reasons.add('insert-unauthorized');
  }
}

function checkInventory(before, after, policy, reasons, counts, logs) {
  const left = new Map(before.inventoryEntries.map((entry) => [entry.path, entry]));
  const right = new Map(after.inventoryEntries.map((entry) => [entry.path, entry]));
  const paths = new Set([...left.keys(), ...right.keys()]);
  counts.inventoryEntriesCompared = paths.size;
  let churn = false;
  for (const path of paths) {
    if (logs.includes(path)) continue;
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

export function compareDataRoot(before, after, casePolicy, { validateLogSuffix } = {}) {
  const reasons = new Set();
  const policy = readPolicy(casePolicy);
  const counts = {
    tablesCompared: 0, rowsCompared: 0, rowsInserted: 0,
    authorizedSessionRows: 0, authorizedChildRows: 0, inventoryEntriesCompared: 0,
  };
  // Preserve the established counts shape for callers using the legacy policy.
  if (policy?.hasEvidenceRules) {
    counts.authorizedValueRows = 0;
    counts.authorizedReferenceRows = 0;
  }
  if (!policy) reasons.add('policy-invalid');

  const validSnapshots = isDataRootSnapshot(before) && isDataRootSnapshot(after);
  if (policy && validSnapshots && policyUsesPrivateTable(policy, before, after)) reasons.add('policy-invalid');

  // A mismatch can leave one side's private rows in the other's public map.
  const logs = validSnapshots && privateTableNamesMatch(before, after) &&
    compareSnapshotLogs(before, after, validateLogSuffix);
  if (!logs) {
    reasons.add('snapshot-invalid');
  } else {
    for (const reason of logs.reasons) reasons.add(reason);
    if (logs.hasDeclarations) counts.logBytesAppended = logs.logBytesAppended;
    if (!authDigestsMatch(before, after)) reasons.add('auth-changed');
    if (!privateTableStateMatches(before, after)) reasons.add('credential-changed');
    const noDatabase = before.integrityText === null && after.integrityText === null;
    const integrityFailed = noDatabase
      ? policy?.session.hasWitnesses
      : before.integrityText !== 'ok' || after.integrityText !== 'ok';
    if (integrityFailed) reasons.add('integrity-failed');
    if (!equal(before.schemaEntries, after.schemaEntries)) reasons.add('schema-changed');
    const leftTables = new Set(before.tableNames);
    const rightTables = new Set(after.tableNames);
    if ([...leftTables].some((name) => !rightTables.has(name))) reasons.add('table-removed');
    if ([...rightTables].some((name) => !leftTables.has(name))) reasons.add('table-added');
    if (policy && !noDatabase && !matchesPolicySchema(policy, before, after)) reasons.add('policy-invalid');
    if (!reasons.has('policy-invalid')) {
      if (noDatabase) {
        if (policy.session.hasWitnesses) reasons.add('session-missing');
      } else {
        checkTables(before, after, new Set([...leftTables, ...rightTables]), policy, reasons, counts);
      }
    }
    checkInventory(before, after, policy, reasons, counts, logs);
  }

  const invalid = reasons.has('policy-invalid') || reasons.has('snapshot-invalid');
  const verdict = invalid ? 'inconclusive' : reasons.size ? 'fail' : 'pass';
  return Object.freeze({
    verdict,
    reasons: Object.freeze(DATA_ROOT_COMPARE_REASONS.filter((reason) => reasons.has(reason))),
    counts: Object.freeze(counts),
  });
}
