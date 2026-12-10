/** Guards OW-098 D20 registration facts and stable v1 bytes. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildRunRegistrationV1, parseRunRegistrationBytes, REQUESTED_MODEL_SOURCE, RUN_REGISTRATION_FILE,
  RUN_REGISTRATION_VERSION, runRegistrationBytes, validateRunRegistrationV1,
} from '../../src/home/lib/meta/run-registration-record.mjs';

const ROOT_COMMIT = '0123456789abcdef0123456789abcdef01234567';

function registrationFacts() {
  return {
    version: 1,
    runId: '12345678-9abc-4def-8abc-123456789abc',
    settlementGeneration: 1,
    orderId: 'OW-098',
    phase: '7.4',
    agent: 'réviseur',
    registeredAt: '2026-12-04T13:50:00.000Z',
    requestedModel: 'test-model',
    requestedModelSource: 'config',
    repositoryIdentity: { version: 1, gitCommonDir: '/repo/.git', rootCommits: [ROOT_COMMIT], reason: null },
  };
}

const EXPECTED_BYTES = Buffer.from(`{
  "version": 1,
  "runId": "12345678-9abc-4def-8abc-123456789abc",
  "settlementGeneration": 1,
  "orderId": "OW-098",
  "phase": "7.4",
  "agent": "réviseur",
  "registeredAt": "2026-12-04T13:50:00.000Z",
  "requestedModel": "test-model",
  "requestedModelSource": "config",
  "repositoryIdentity": {
    "version": 1,
    "gitCommonDir": "/repo/.git",
    "rootCommits": [
      "0123456789abcdef0123456789abcdef01234567"
    ],
    "reason": null
  }
}
`, 'utf8');

test('builds a frozen registration and round-trips the literal v1 bytes', () => {
  const facts = registrationFacts();
  const record = buildRunRegistrationV1(facts);
  const bytes = runRegistrationBytes(record);
  const parsed = parseRunRegistrationBytes(bytes);

  assert.equal(RUN_REGISTRATION_FILE, 'run-registration.json');
  assert.equal(RUN_REGISTRATION_VERSION, 1);
  assert.equal(validateRunRegistrationV1(record), true);
  assert.deepEqual(record, facts);
  assert.deepEqual(bytes, EXPECTED_BYTES);
  assert.deepEqual(parsed, record);
  assert.deepEqual(runRegistrationBytes(parsed), bytes);
  for (const value of [record, parsed]) {
    assert.ok(Object.isFrozen(value));
    assert.ok(Object.isFrozen(value.repositoryIdentity));
    assert.ok(Object.isFrozen(value.repositoryIdentity.rootCommits));
  }
  assert.notStrictEqual(record.repositoryIdentity, facts.repositoryIdentity);
  assert.notStrictEqual(record.repositoryIdentity.rootCommits, facts.repositoryIdentity.rootCommits);
  facts.repositoryIdentity.rootCommits.push('f'.repeat(40));
  assert.deepEqual(runRegistrationBytes(record), bytes);
});

test('builds and parses fields in canonical order from unordered input', () => {
  const facts = registrationFacts();
  facts.repositoryIdentity = Object.fromEntries(Object.entries(facts.repositoryIdentity).reverse());
  const unordered = Object.fromEntries(Object.entries(facts).reverse());
  const inputBytes = Buffer.from(JSON.stringify(unordered), 'utf8');

  assert.deepEqual(runRegistrationBytes(buildRunRegistrationV1(unordered)), EXPECTED_BYTES);
  assert.deepEqual(runRegistrationBytes(parseRunRegistrationBytes(inputBytes)), EXPECTED_BYTES);
});

test('accepts future positive safe settlement generations through the codec', () => {
  for (const settlementGeneration of [2, Number.MAX_SAFE_INTEGER]) {
    const record = buildRunRegistrationV1({ ...registrationFacts(), settlementGeneration });
    assert.equal(parseRunRegistrationBytes(runRegistrationBytes(record)).settlementGeneration, settlementGeneration);
  }
});

test('accepts all run profile model sources with their matching model values', () => {
  assert.deepEqual(REQUESTED_MODEL_SOURCE, ['config', 'family', 'codex default', 'family-unresolved']);
  assert.ok(Object.isFrozen(REQUESTED_MODEL_SOURCE));
  for (const [requestedModelSource, requestedModel] of [
    ['config', 'test-model'], ['family', 'test-model'], ['codex default', null], ['family-unresolved', null],
  ]) {
    const facts = { ...registrationFacts(), requestedModelSource, requestedModel };
    assert.deepEqual(buildRunRegistrationV1(facts), facts);
  }
});

test('accepts nullable order and phase with a reason-bearing D17 identity', () => {
  const facts = {
    ...registrationFacts(),
    orderId: null,
    phase: null,
    registeredAt: '2026-12-04T13:50:00+01:00',
    repositoryIdentity: { version: 1, gitCommonDir: null, rootCommits: null, reason: 'not_a_repository' },
  };
  const record = buildRunRegistrationV1(facts);
  assert.deepEqual(parseRunRegistrationBytes(runRegistrationBytes(record)), facts);
});

for (const [label, field, change] of [
  ['wrong version', 'version', (f) => { f.version = 2; }],
  ['legacy run ID', 'runId', (f) => { f.runId = '2026-12-04_135000_ow098'; }],
  ['zero generation', 'settlementGeneration', (f) => { f.settlementGeneration = 0; }],
  ['negative generation', 'settlementGeneration', (f) => { f.settlementGeneration = -1; }],
  ['fractional generation', 'settlementGeneration', (f) => { f.settlementGeneration = 1.5; }],
  ['unsafe generation', 'settlementGeneration', (f) => { f.settlementGeneration = Number.MAX_SAFE_INTEGER + 1; }],
  ['string generation', 'settlementGeneration', (f) => { f.settlementGeneration = '1'; }],
  ['non-string order ID', 'orderId', (f) => { f.orderId = 98; }],
  ['non-string phase', 'phase', (f) => { f.phase = false; }],
  ['empty agent', 'agent', (f) => { f.agent = ''; }],
  ['non-string agent', 'agent', (f) => { f.agent = null; }],
  ['non-ISO timestamp', 'registeredAt', (f) => { f.registeredAt = 'December 4, 2026'; }],
  ['impossible date', 'registeredAt', (f) => { f.registeredAt = '2026-02-29T13:50:00Z'; }],
  ['unknown model source', 'requestedModelSource', (f) => { f.requestedModelSource = 'default'; }],
  ['empty requested model', 'requestedModel', (f) => { f.requestedModel = ''; }],
  ['non-string requested model', 'requestedModel', (f) => { f.requestedModel = 1; }],
  ['model with codex default', 'requestedModel', (f) => { f.requestedModelSource = 'codex default'; }],
  ['model with unresolved family', 'requestedModel', (f) => { f.requestedModelSource = 'family-unresolved'; }],
  ['null model with config', 'requestedModel', (f) => { f.requestedModel = null; }],
  ['null model with family', 'requestedModel', (f) => {
    f.requestedModelSource = 'family';
    f.requestedModel = null;
  }],
  ['identity without roots or a reason', 'repositoryIdentity', (f) => { f.repositoryIdentity.rootCommits = null; }],
  ['unsupported identity version', 'repositoryIdentity', (f) => { f.repositoryIdentity.version = 2; }],
  ['missing identity key', 'repositoryIdentity.reason', (f) => { delete f.repositoryIdentity.reason; }],
  ['extra identity key', 'repositoryIdentity.extra', (f) => { f.repositoryIdentity.extra = null; }],
  ['missing record key', 'registration.phase', (f) => { delete f.phase; }],
  ['extra record key', 'registration.extra', (f) => { f.extra = null; }],
]) {
  test(`rejects ${label}`, () => {
    const facts = registrationFacts();
    change(facts);
    const error = { name: 'TypeError', message: new RegExp(`^${RegExp.escape(field)} `) };
    assert.throws(() => validateRunRegistrationV1(facts), error);
    assert.throws(() => buildRunRegistrationV1(facts), error);
    assert.throws(() => runRegistrationBytes(facts), error);
    assert.throws(() => parseRunRegistrationBytes(Buffer.from(JSON.stringify(facts), 'utf8')), error);
  });
}

test('distinguishes malformed bytes from invalid registration JSON', () => {
  assert.throws(() => parseRunRegistrationBytes(new Uint8Array(EXPECTED_BYTES)), {
    name: 'TypeError', message: 'buffer must be a Buffer',
  });
  assert.throws(() => parseRunRegistrationBytes(Buffer.from([0xff])), {
    name: 'SyntaxError', message: /must be UTF-8/,
  });
  assert.throws(() => parseRunRegistrationBytes(Buffer.from('{', 'utf8')), {
    name: 'SyntaxError', message: /^cannot parse run-registration\.json:/,
  });
  assert.throws(() => parseRunRegistrationBytes(Buffer.from('null', 'utf8')), {
    name: 'TypeError', message: 'registration must be an object',
  });
});
