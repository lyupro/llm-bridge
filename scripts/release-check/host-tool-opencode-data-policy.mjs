/**
 * Plan_84 D10 and advisor run 2026-12-06_230354_plan84-s4c3a-policy-20261206
 * (r2, r3, r5) keep case evidence in the caller, require whole typed tuples,
 * and let independently witnessed values seed rules even without a session ID.
 * The advisor's counterargument is why carriers and selectors are explicit:
 * the caller must establish that a column actually supplies the target keys.
 */
import { isDeepStrictEqual, types } from 'node:util';
import { hasPrivateTable } from './host-tool-opencode-data-snapshot.mjs';

export const REFERENCE_SELECTORS = Object.freeze({
  value: (value) => [value],
  'json-object-values': (value) => {
    if (typeof value !== 'string') return [];
    try {
      const object = JSON.parse(value);
      if (object === null || typeof object !== 'object' || Array.isArray(object)) return [];
      return Object.values(object).filter((entry) => typeof entry === 'string');
    } catch {
      return [];
    }
  },
});

const isName = (value) => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const isKey = (value) => typeof value === 'string' || typeof value === 'bigint' ||
  (typeof value === 'number' && !Number.isNaN(value)) || types.isUint8Array(value);
const isTupleValue = (value) => typeof value === 'string' || typeof value === 'bigint' || value === null;

export const hasKey = (keys, value) => keys.some((key) => isDeepStrictEqual(key, value));
const hasScalarKey = (definition) => definition.primaryKeyColumns.length === 1;
export const hasDeclaredScalarKey = (definition) => definition.hasDeclaredPrimaryKey && hasScalarKey(definition);

function dataProperty(object, name) {
  const descriptor = Object.getOwnPropertyDescriptor(object, name);
  return descriptor?.value;
}

function record(input, fields, optional = []) {
  if (input === null || typeof input !== 'object') return undefined;
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const keys = Reflect.ownKeys(input);
  const expected = [...fields, ...optional.filter((name) => keys.includes(name))];
  if (keys.length !== expected.length) return undefined;
  const values = expected.map((field) => dataProperty(input, field));
  if (values.includes(undefined)) return undefined;
  return Object.fromEntries(expected.map((field, index) => [field, values[index]]));
}

function list(input) {
  if (!Array.isArray(input)) return undefined;
  const length = dataProperty(input, 'length');
  if (Reflect.ownKeys(input).length !== length + 1) return undefined;
  const values = Array.from({ length }, (_, index) => dataProperty(input, index));
  return values.includes(undefined) ? undefined : values;
}

function sessionRule(input) {
  const session = record(input, ['table', 'ids']);
  if (!session || !isName(session.table)) return undefined;
  const suppliedIds = list(session.ids);
  if (!suppliedIds) return undefined;

  const ids = [];
  for (const id of suppliedIds) {
    if (!isKey(id)) return undefined;
    const key = types.isUint8Array(id) ? new Uint8Array(id) : id;
    if (hasKey(ids, key)) return undefined;
    ids.push(key);
  }
  // Keep the copied BLOB witnesses private so callers cannot mutate their bytes.
  return {
    kind: 'session', table: session.table, hasWitnesses: ids.length > 0,
    allows: (key) => hasKey(ids, key),
    hasMissingWitness: (keys) => ids.some((id) => !hasKey(keys, id)),
  };
}

function childRule(input) {
  const rule = record(input, ['table', 'column', 'parent'], ['consistent']);
  if (!rule || ![rule.table, rule.column, rule.parent].every(isName)) return undefined;
  const supplied = Object.hasOwn(rule, 'consistent') ? list(rule.consistent) : [];
  if (!supplied) return undefined;
  const consistent = [];
  for (const entry of supplied) {
    const pair = list(entry);
    if (!pair || pair.length !== 2 || !pair.every(isName)) return undefined;
    consistent.push(Object.freeze(pair));
  }
  return { kind: 'child', table: rule.table, column: rule.column, from: rule.parent,
    consistent: Object.freeze(consistent) };
}

function valueRule(input) {
  const rule = record(input, ['table', 'columns', 'tuples']);
  if (!rule || !isName(rule.table)) return undefined;
  const columns = list(rule.columns);
  const suppliedTuples = list(rule.tuples);
  if (!columns?.length || !columns.every(isName) || !suppliedTuples) return undefined;
  const tuples = [];
  for (const suppliedTuple of suppliedTuples) {
    const tuple = list(suppliedTuple);
    if (!tuple || tuple.length !== columns.length || !tuple.every(isTupleValue)) return undefined;
    tuples.push(Object.freeze(tuple));
  }
  return { kind: 'value', table: rule.table, columns: Object.freeze(columns), tuples: Object.freeze(tuples) };
}

function referenceRule(input) {
  const rule = record(input, ['table', 'from', 'column', 'selector']);
  if (!rule || ![rule.table, rule.from, rule.selector].every(isName) ||
      !Object.hasOwn(REFERENCE_SELECTORS, rule.selector)) {
    return undefined;
  }
  const columns = isName(rule.column) ? [rule.column] : list(rule.column);
  if (!columns?.length || !columns.every(isName)) return undefined;
  return { kind: 'reference', table: rule.table, from: rule.from, selector: rule.selector,
    columns: Object.freeze(columns) };
}

function parsePolicy(input) {
  const fields = record(input, ['sessions', 'children', 'migrationTables', 'allowDatabaseChurn'],
    ['values', 'references']);
  if (!fields || typeof fields.allowDatabaseChurn !== 'boolean') return undefined;
  const session = sessionRule(fields.sessions);
  const migrations = list(fields.migrationTables);
  if (!session || !migrations) return undefined;

  const tables = new Set([session.table]);
  for (const name of migrations) {
    if (!isName(name) || tables.has(name)) return undefined;
    tables.add(name);
  }
  const orderedRules = [Object.freeze(session)];
  const bySource = new Map();
  for (const [name, parseRule] of [['children', childRule], ['values', valueRule], ['references', referenceRule]]) {
    if (!Object.hasOwn(fields, name)) continue;
    const inputs = list(fields[name]);
    if (!inputs) return undefined;
    for (const inputRule of inputs) {
      const rule = parseRule(inputRule);
      if (!rule || tables.has(rule.table)) return undefined;
      tables.add(rule.table);
      Object.freeze(rule);
      if (rule.kind === 'value') {
        orderedRules.push(rule);
      } else {
        if (!bySource.has(rule.from)) bySource.set(rule.from, []);
        bySource.get(rule.from).push(rule);
      }
    }
  }
  // Every dependent rule has one source. Walking from the evidence rules
  // orders all usable rules and detects cycles and sources lacking authority.
  for (const rule of orderedRules) orderedRules.push(...(bySource.get(rule.table) ?? []));
  if (orderedRules.length + migrations.length !== tables.size) return undefined;

  return Object.freeze({
    session, orderedRules: Object.freeze(orderedRules), tables: Object.freeze([...tables]),
    migrationTables: Object.freeze(migrations), allowDatabaseChurn: fields.allowDatabaseChurn,
    hasEvidenceRules: Object.hasOwn(fields, 'values') || Object.hasOwn(fields, 'references'),
  });
}

export function readPolicy(input) {
  try {
    return parsePolicy(input);
  } catch {
    // A malformed object can throw during validation. Its error stays private.
    return undefined;
  }
}

export function policyUsesPrivateTable(policy, before, after) {
  return policy.tables.some((name) => hasPrivateTable(before, name) || hasPrivateTable(after, name));
}

export function matchesPolicySchema(policy, before, after) {
  const definitions = (name) => [before.getTableDefinition(name), after.getTableDefinition(name)].filter(Boolean);
  const caseDefinition = (name) => after.getTableDefinition(name) ?? before.getTableDefinition(name);
  // Keep a dropped table recognizable so comparison can report the regression.
  if (policy.tables.some((name) => definitions(name).length === 0)) return false;
  return policy.orderedRules.every((rule) => {
    const target = definitions(rule.table);
    switch (rule.kind) {
      case 'session':
        return target.some(hasDeclaredScalarKey);
      case 'child':
        return target.some((definition) => definition.columns.includes(rule.column)) &&
          definitions(rule.from).some(hasScalarKey) &&
          rule.consistent.every(([childColumn, parentColumn]) =>
            caseDefinition(rule.table).columns.includes(childColumn) &&
            caseDefinition(rule.from).columns.includes(parentColumn));
      case 'value':
        return rule.columns.every((column) => caseDefinition(rule.table).columns.includes(column));
      case 'reference':
        return hasDeclaredScalarKey(caseDefinition(rule.table)) &&
          rule.columns.every((column) => caseDefinition(rule.from).columns.includes(column));
    }
  });
}
