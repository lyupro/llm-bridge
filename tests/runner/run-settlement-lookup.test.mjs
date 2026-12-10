/** Guards OW-098 D34 lookup by recorded attempt ID and exact settlement bytes. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readRunAttemptId } from '../../src/home/lib/meta/run-attempt-id.mjs';
import {
  buildRunRegistrationV1, RUN_REGISTRATION_FILE, runRegistrationBytes,
} from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import {
  buildSettlementV1, parseSettlementBytes, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, settlementBytes,
} from '../../src/home/lib/meta/run-settlement.mjs';
import { publishRunBytesOnce } from '../../src/home/lib/publish-once.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import {
  findRunSettlement, RUN_SETTLEMENT_LOOKUP_PROTOCOL,
} from '../../src/home/lib/runner/run-settlement-lookup.mjs';
import { closeRunSettlement, settleRun } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { withTempTree } from '../temp-tree.mjs';

const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const OTHER_RUN_ID = '23456789-abcd-4efa-9bcd-23456789abcd';
const REGISTERED_AT = '2026-12-10T21:40:00.000Z';
const REPOSITORY_IDENTITY = { version: 1, gitCommonDir: '/repo/.git', rootCommits: [], reason: null };
const OBSERVATIONS = {
  finishedAt: '2026-12-10T21:41:00.000Z',
  endCause: 'completed',
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};

function settlementV1(runId) {
  return buildSettlementV1({
    version: 1,
    runId,
    orderId: 'OW-098',
    phase: '7.6a',
    agent: 'codex',
    repositoryIdentity: REPOSITORY_IDENTITY,
    registeredAt: REGISTERED_AT,
    ...OBSERVATIONS,
    lifecycle: 'terminal',
    outcome: 'OK',
    outcomeReason: null,
    endCauseReason: null,
    artifacts: {
      task: { path: null, sha256: null, reason: 'absent' },
      report: { path: null, sha256: null, reason: 'absent' },
    },
    delivery: {
      stdinSha256: null, taskBodySha256: null, bodyIncludedAndWriteCompleted: null,
      resumedFromRunId: null, reason: 'not_captured',
    },
    model: {
      served: null, servedSource: null, servedReason: 'not_reported', requested: null, requestedSource: null,
    },
  });
}

function withProject(work) {
  return withTempTree('run-settlement-lookup-', (root) => {
    const projectDir = path.join(root, 'project');
    fs.mkdirSync(projectDir);
    return work(projectDir);
  });
}

function makeAttempt(projectDir, name, runId) {
  const dir = path.join(projectDir, name);
  fs.mkdirSync(dir);
  if (runId !== undefined) publishRunId(dir, runId);
  return dir;
}

function publishV1Settlement(dir) {
  // D34 preserves the stored formatting, including the final CRLF.
  const bytes = Buffer.from(` ${JSON.stringify(settlementV1(RUN_ID))}\r\n`, 'utf8');
  publishRunBytesOnce(path.join(dir, SETTLEMENT_SEAL_FILE), bytes);
  assert.deepEqual(settleRun(dir), { outcome: 'published' });
}

function publishV2Settlement(dir) {
  const registration = buildRunRegistrationV1({
    version: 1,
    runId: RUN_ID,
    settlementGeneration: 1,
    orderId: 'OW-098',
    phase: '7.6a',
    agent: 'codex',
    registeredAt: REGISTERED_AT,
    requestedModel: 'test-model',
    requestedModelSource: 'family',
    repositoryIdentity: REPOSITORY_IDENTITY,
  });
  fs.writeFileSync(path.join(dir, RUN_REGISTRATION_FILE), runRegistrationBytes(registration));
  fs.writeFileSync(path.join(dir, 'status.json'),
    JSON.stringify({ status: 'OK', [SETTLEMENT_GENERATION_STATUS_KEY]: 1 }), 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), '{"status":"OK"}', 'utf8');
  assert.equal(closeRunSettlement(dir, OBSERVATIONS).outcome, 'settled');
}

test('exposes lookup protocol version 1', () => {
  assert.equal(RUN_SETTLEMENT_LOOKUP_PROTOCOL, 1);
});

for (const [version, publish] of [[1, publishV1Settlement], [2, publishV2Settlement]]) {
  test(`returns the exact stored v${version} Buffer including the final newline`, () => withProject((projectDir) => {
    const dir = makeAttempt(projectDir, '2026-12-10_214000.rid1_run', RUN_ID);
    publish(dir);
    const bytes = fs.readFileSync(path.join(dir, SETTLEMENT_FILE));
    assert.equal(parseSettlementBytes(bytes).version, version);
    assert.equal(bytes.at(-1), 0x0a);

    const result = findRunSettlement(projectDir, RUN_ID);
    assert.deepEqual(result, { outcome: 'found', dir, bytes });
    assert.ok(Object.isFrozen(result));
  }));
}

test('returns not_found for a nonmatching recorded ID and ignores nested attempts and files', () => withProject((projectDir) => {
  const other = makeAttempt(projectDir, '2026-12-10_214000.rid1_other', OTHER_RUN_ID);
  makeAttempt(other, '2026-12-10_214100.rid1_nested', RUN_ID);
  fs.writeFileSync(path.join(projectDir, '2026-12-10_214200.rid1_file'), '', 'utf8');

  for (const id of [RUN_ID, OTHER_RUN_ID.toUpperCase(), ` ${OTHER_RUN_ID}`]) {
    const result = findRunSettlement(projectDir, id);
    assert.deepEqual(result, { outcome: 'not_found' });
    assert.ok(Object.isFrozen(result));
  }
}));

test('a legacy folder name and its derived ID never match', () => withProject((projectDir) => {
  const name = '2026-12-10_214000_legacy';
  const legacyDir = makeAttempt(projectDir, name);
  const { runId } = readRunAttemptId({ runDir: legacyDir });

  assert.deepEqual(findRunSettlement(projectDir, name), { outcome: 'not_found' });
  assert.deepEqual(findRunSettlement(projectDir, runId), { outcome: 'not_found' });
}));

test('siblings with missing, corrupt, unreadable, unsupported, or inconsistent IDs do not block a match', () => withProject((projectDir) => {
  makeAttempt(projectDir, '2026-12-10_214000.rid1_missing');
  const broken = makeAttempt(projectDir, '2026-12-10_214100.rid1_broken');
  fs.writeFileSync(path.join(broken, RUN_ID_FILE), '{', 'utf8');
  const unreadable = makeAttempt(projectDir, '2026-12-10_214200.rid1_unreadable');
  fs.mkdirSync(path.join(unreadable, RUN_ID_FILE));
  const unsupported = makeAttempt(projectDir, '2026-12-10_214300.rid1_unsupported');
  fs.writeFileSync(path.join(unsupported, RUN_ID_FILE), JSON.stringify({ version: 2, runId: RUN_ID }), 'utf8');
  const inconsistent = makeAttempt(projectDir, '2026-12-10_214400_inconsistent', RUN_ID);
  fs.writeFileSync(path.join(inconsistent, SETTLEMENT_FILE), settlementBytes(settlementV1(RUN_ID)));
  const dir = makeAttempt(projectDir, '2026-12-10_214500.rid1_found', RUN_ID);
  publishV1Settlement(dir);

  assert.deepEqual(findRunSettlement(projectDir, RUN_ID), {
    outcome: 'found', dir, bytes: fs.readFileSync(path.join(dir, SETTLEMENT_FILE)),
  });
}));

test('duplicate recorded IDs return sorted directories before reading any settlement', (t) => withProject((projectDir) => {
  const unsealed = makeAttempt(projectDir, '2026-12-10_214000.rid1_z', RUN_ID);
  const sealed = makeAttempt(projectDir, '2026-12-10_214000.rid1_a', RUN_ID);
  publishV1Settlement(sealed);
  const readdirSync = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, options) => {
    const entries = readdirSync(dir, options);
    if (dir !== projectDir || !options?.withFileTypes) return entries;
    return entries.sort((left, right) => right.name.localeCompare(left.name));
  });
  const readFile = t.mock.method(fs, 'readFileSync');

  const result = findRunSettlement(projectDir, RUN_ID);
  const readFiles = readFile.mock.calls.map(({ arguments: [file] }) => file);
  assert.deepEqual(readFiles, [path.join(sealed, RUN_ID_FILE), path.join(unsealed, RUN_ID_FILE)]);
  assert.deepEqual(result, { outcome: 'ambiguous', dirs: [sealed, unsealed] });
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.dirs));
}));

test('returns not_sealed without publishing a settlement from an existing seal', () => withProject((projectDir) => {
  const dir = makeAttempt(projectDir, '2026-12-10_214000.rid1_run', RUN_ID);
  const sealFile = path.join(dir, SETTLEMENT_SEAL_FILE);
  const bytes = settlementBytes(settlementV1(RUN_ID));
  publishRunBytesOnce(sealFile, bytes);
  const entries = fs.readdirSync(dir).sort();

  const result = findRunSettlement(projectDir, RUN_ID);
  assert.deepEqual(result, { outcome: 'not_sealed', dir });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(fs.readdirSync(dir).sort(), entries);
  assert.deepEqual(fs.readFileSync(sealFile), bytes);
}));

for (const [label, bytes, reason] of [
  ['a different runId', settlementBytes(settlementV1(OTHER_RUN_ID)), /runId does not match/],
  ['corrupt JSON', Buffer.from('not JSON', 'utf8'), /JSON/],
]) {
  test(`returns invalid with the integrity message for ${label}`, () => withProject((projectDir) => {
    const dir = makeAttempt(projectDir, '2026-12-10_214000.rid1_run', RUN_ID);
    const file = path.join(dir, SETTLEMENT_FILE);
    fs.writeFileSync(file, bytes);

    const result = findRunSettlement(projectDir, RUN_ID);
    assert.equal(result.outcome, 'invalid');
    assert.equal(result.dir, dir);
    assert.ok(result.message.startsWith(`Settlement integrity failure for ${file}: `));
    assert.match(result.message, reason);
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(fs.readFileSync(file), bytes);
  }));
}

test('returns not_found with a reason when the project directory is missing', () => withTempTree('run-settlement-lookup-', (root) => {
  assert.deepEqual(findRunSettlement(path.join(root, 'missing'), RUN_ID), { outcome: 'not_found', reason: 'ENOENT' });
}));

test('returns not_found with a reason when the project path is a file', () => withTempTree('run-settlement-lookup-', (root) => {
  const file = path.join(root, 'project');
  fs.writeFileSync(file, '', 'utf8');
  assert.deepEqual(findRunSettlement(file, RUN_ID), { outcome: 'not_found', reason: 'ENOTDIR' });
}));

test('rejects a blank or non-string runId before reading the project', () => {
  for (const runId of ['', ' \t\r\n', null, undefined, 7]) {
    assert.throws(() => findRunSettlement(null, runId), { name: 'TypeError', message: /runId/ });
  }
});
