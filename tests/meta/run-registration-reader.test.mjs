/** Guards OW-098 D20 settlement marker precedence and its classifier contract. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readRecordFact } from '../../src/home/lib/meta/record-fact.mjs';
import { readRunAttemptId } from '../../src/home/lib/meta/run-attempt-id.mjs';
import { classifyRunAttempt } from '../../src/home/lib/meta/run-classification.mjs';
import {
  buildRunRegistrationV1, RUN_REGISTRATION_FILE, RUN_REGISTRATION_VERSION, runRegistrationBytes,
} from '../../src/home/lib/meta/run-registration-record.mjs';
import {
  readRunSettlementRegistration, SETTLEMENT_GENERATION_STATUS_KEY,
} from '../../src/home/lib/meta/run-registration-reader.mjs';
import { IDENTITY_REASON, REPOSITORY_IDENTITY_VERSION } from '../../src/home/lib/runner/repository-identity.mjs';
import { RUN_ID_FILE, RUN_ID_VERSION } from '../../src/home/lib/runner/run-id.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const OTHER_RUN_ID = '23456789-abcd-4efa-9bcd-23456789abcd';
const DIRECTORY = Symbol('directory fixture');
const absent = { kind: 'absent' };
const invalid = { kind: 'invalid' };
const unreadable = { kind: 'unreadable' };
const conflict = { kind: 'conflict' };
const present = (value) => ({ kind: 'present', value });
const jsonBytes = (value) => Buffer.from(JSON.stringify(value), 'utf8');
const finishedStatus = { state: 'finished', status: 'OK' };
const statusWithMarker = (value) => jsonBytes({ ...finishedStatus, settlement_generation: value });
const brokenJson = Buffer.from('{', 'utf8');

const record = buildRunRegistrationV1({
  version: RUN_REGISTRATION_VERSION,
  runId: RUN_ID,
  settlementGeneration: 1,
  orderId: 'OW-098',
  phase: '7.4',
  agent: 'reviewer',
  registeredAt: '2026-12-04T13:50:00Z',
  requestedModel: null,
  requestedModelSource: 'codex default',
  repositoryIdentity: {
    version: REPOSITORY_IDENTITY_VERSION,
    gitCommonDir: null,
    rootCommits: null,
    reason: IDENTITY_REASON.PROBE_FAILED,
  },
});
const record2 = buildRunRegistrationV1({ ...record, settlementGeneration: 2 });
const recordBytes = runRegistrationBytes(record);
const record2Bytes = runRegistrationBytes(record2);
const newerVersion = RUN_REGISTRATION_VERSION + 1;
const classification = (evidence, lifecycle, outcome, outcomeReason) => ({
  evidence, lifecycle, outcome, outcomeReason, endCause: null,
});

function writeFixture(file, contents) {
  if (contents === DIRECTORY) fs.mkdirSync(file);
  else if (contents !== null) fs.writeFileSync(file, contents);
}

function makeRun(t, { status = jsonBytes(finishedStatus), file = null, runId = RUN_ID, legacy = false } = {}) {
  const root = makeTempTree('run-registration-reader-');
  t.after(() => removeTempTree(root));
  const runName = legacy ? '2026-12-04_135000_ow098' : '2026-12-04_135000.rid1_ow098';
  const runDir = path.join(root, 'project', runName);
  fs.mkdirSync(runDir, { recursive: true });
  const statusFile = path.join(runDir, 'status.json');
  writeFixture(statusFile, status);
  writeFixture(path.join(runDir, RUN_REGISTRATION_FILE), file);
  if (!legacy && runId !== null) {
    writeFixture(path.join(runDir, RUN_ID_FILE), jsonBytes({ version: RUN_ID_VERSION, runId }));
  }
  return { runDir, statusFact: readRecordFact(statusFile), runIdFact: readRunAttemptId({ runDir }) };
}

function readWithoutWrites(facts) {
  const entries = fs.readdirSync(facts.runDir).sort();
  const result = readRunSettlementRegistration(facts);
  assert.deepEqual(fs.readdirSync(facts.runDir).sort(), entries);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.markerFact));
  if (result.registration !== null) {
    assert.ok(Object.isFrozen(result.registration));
    assert.ok(Object.isFrozen(result.registration.repositoryIdentity));
  }
  return result;
}

test('exports the startup status marker key', () => {
  assert.equal(SETTLEMENT_GENERATION_STATUS_KEY, 'settlement_generation');
});

for (const [label, fixture, markerFact, registration = null, classified] of [
  ['intact 7.3 attempt', {}, absent, null, classification('legacy', 'terminal', 'OK', null)],
  ['no status or registration', { status: null }, absent],
  ['unreadable status without registration', { status: DIRECTORY }, unreadable],
  ['invalid status without registration', { status: brokenJson }, invalid],
  ['lone valid status marker', { status: statusWithMarker(1) }, conflict, null,
    classification('settlement', 'indeterminate', null, 'conflict')],
  ['lone malformed status marker', { status: statusWithMarker(null) }, conflict],
  ['unreadable registration takes precedence over a lone status marker',
    { file: DIRECTORY, status: statusWithMarker(1) }, unreadable],
  ['broken registration JSON takes precedence over a lone status marker',
    { file: brokenJson, status: statusWithMarker(1) }, invalid],
  ['registration with wrong keys', { file: jsonBytes({ ...record, extra: true }) }, invalid],
  ['registration with invalid identity', { file: jsonBytes({
    ...record, repositoryIdentity: { ...record.repositoryIdentity, reason: null },
  }) }, invalid],
  ['newer registration version takes precedence over malformed status and missing run ID',
    { file: jsonBytes({ version: newerVersion }), status: statusWithMarker(null), runId: null }, present(null)],
  ['non-object registration JSON', { file: jsonBytes([{ version: newerVersion }]) }, invalid],
  ['newer registration with invalid UTF-8', { file: Buffer.concat([
    Buffer.from(`{"version":${newerVersion},"text":"`, 'utf8'), Buffer.from([0xff]), Buffer.from('"}', 'utf8'),
  ]) }, invalid],
  ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '2'].map((version) => [
    `malformed registration version ${JSON.stringify(version)}`, { file: jsonBytes({ version }) }, invalid,
  ]),
  ['valid registration in a legacy run', { file: recordBytes, legacy: true }, conflict],
  ['run ID failure takes precedence over a malformed status marker',
    { file: recordBytes, status: statusWithMarker(null), runId: null }, conflict],
  ['valid registration bound to another UUID', { file: recordBytes, runId: OTHER_RUN_ID }, conflict],
  ['status generation 1 and registration generation 2', { file: record2Bytes, status: statusWithMarker(1) }, conflict],
  ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', null].map((generation) => [
    `malformed status marker ${JSON.stringify(generation)} with valid registration`,
    { file: recordBytes, status: statusWithMarker(generation) }, invalid,
  ]),
  ['valid registration and matching status marker', { file: recordBytes, status: statusWithMarker(1) },
    present(1), record, classification('settlement', 'indeterminate', null, 'closure_unproven')],
  ['valid registration and no status key', { file: recordBytes }, present(1), record],
  ['valid registration and absent status', { file: recordBytes, status: null }, present(1), record],
  ['valid registration and unreadable status', { file: recordBytes, status: DIRECTORY }, present(1), record],
  ['valid registration and invalid status', { file: recordBytes, status: brokenJson }, present(1), record],
  ['valid registration and status both at generation 2',
    { file: record2Bytes, status: statusWithMarker(2) }, present(2), record2],
]) {
  test(label, (t) => {
    const facts = makeRun(t, fixture);
    const result = readWithoutWrites(facts);
    assert.deepEqual(result, { markerFact, registration });
    if (classified) {
      assert.deepEqual(classifyRunAttempt({
        markerFact: result.markerFact,
        runIdFact: facts.runIdFact,
        statusFact: facts.statusFact,
        settlementFact: absent,
        metaFact: present({ status: 'OK' }),
        liveness: null,
      }), classified);
    }
  });
}

test('an inherited status key does not declare a marker', (t) => {
  const facts = makeRun(t);
  Object.setPrototypeOf(facts.statusFact.value, { settlement_generation: 1 });
  assert.deepEqual(readWithoutWrites(facts), { markerFact: absent, registration: null });
});
