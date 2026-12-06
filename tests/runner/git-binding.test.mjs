import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempTree } from '../temp-tree.mjs';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import {
  GIT_READ_PROTOCOL,
  activateBinding,
  decodeBindingRecord,
  encodeBindingRecord,
  gitReadRegistryDir,
  newBindingToken,
  resolveBinding,
  resolveRegisteredBinding,
  retireLaunch,
  tokenKey,
} from '../../src/home/lib/runner/git-binding.mjs';

const NOW = new Date('2026-12-06T20:00:00.000Z');
const EXPIRES = '2026-12-06T21:00:00.000Z';
const ABSOLUTE_ROOT = path.parse(process.cwd()).root;

function fields(overrides = {}) {
  return {
    protocolVersion: GIT_READ_PROTOCOL,
    launchId: 'launch-1',
    homeId: 'home-1',
    superproject: path.join(ABSOLUTE_ROOT, 'worktree'),
    role: 'codex-review',
    phase: 'révision',
    grant: {
      paths: { kind: 'listed', list: ['src/évidence.mjs', 'docs'] },
      operations: ['status', 'diff-base', 'log'],
      target: { kind: 'base', commit: 'a'.repeat(40) },
      history: { maxCount: 20 },
    },
    expiresAt: EXPIRES,
    ...overrides,
  };
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function fixture(overrides) {
  const root = makeTempTree('git-binding-');
  const stateDir = path.join(root, 'state');
  const registryDir = gitReadRegistryDir(stateDir);
  const runDir = path.join(root, 'run');
  const recordFile = path.join(runDir, 'git-binding.json');
  const token = newBindingToken();
  const registrationFile = path.join(registryDir, `${tokenKey(token)}.json`);
  const record = fields(overrides);
  const { bytes, digest } = encodeBindingRecord(record);

  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({ state: 'running', pid: process.pid }), 'utf8');
  fs.writeFileSync(recordFile, bytes);
  await activateBinding({ stateDir, token, runDir, recordFile, digest, launchId: record.launchId, expiresAt: record.expiresAt });
  return { root, stateDir, registryDir, token, runDir, recordFile, registrationFile, record, digest };
}

function readIndex(f) {
  return readJsonFileSync(f.registrationFile);
}

function changeIndex(f, changes) {
  fs.writeFileSync(f.registrationFile, JSON.stringify({ ...readIndex(f), ...changes }), 'utf8');
}

function resolve(f, overrides = {}) {
  return resolveBinding({ stateDir: f.stateDir, token: f.token, expectedHomeId: 'home-1', now: NOW, ...overrides });
}

function refused(reason) {
  return { ok: false, outcome: 'git-evidence-unavailable', reason };
}

function reverseKeys(value) {
  if (Array.isArray(value) || value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reverseKeys(child)]));
}

test('binding codec round trips with identical UTF-8 bytes for reordered keys', () => {
  const record = fields();
  const { bytes, digest } = encodeBindingRecord(record);
  assert.ok(Buffer.isBuffer(bytes));
  assert.ok(bytes.includes(Buffer.from('é', 'utf8')));
  assert.equal(bytes[0], '{'.charCodeAt(0));
  assert.equal(digest, hash(bytes));
  assert.deepEqual(decodeBindingRecord(bytes, digest), record);
  assert.deepEqual(encodeBindingRecord(reverseKeys(record)), { bytes, digest });
});

test('codec preserves explicit whole and empty listed grants and all target variants', () => {
  for (const [role, paths, target] of [
    ['codex-review', { kind: 'listed', list: [] }, { kind: 'uncommitted' }],
    ['codex-advisor', { kind: 'whole' }, { kind: 'none' }],
    ['codex-arbiter', { kind: 'whole' }, { kind: 'commit', commit: 'B'.repeat(64) }],
    ['codex-scout', { kind: 'listed', list: ['src'] }, { kind: 'base', commit: 'a'.repeat(40) }],
  ]) {
    const record = fields({ role, phase: null, grant: { paths, operations: [], target, history: null } });
    const { bytes, digest } = encodeBindingRecord(record);
    assert.deepEqual(decodeBindingRecord(bytes, digest), record);
  }
});

test('encoder refuses missing, unknown or malformed fields at each level', () => {
  const valid = fields();
  for (const key of Object.keys(valid)) {
    const record = { ...valid };
    delete record[key];
    assert.throws(() => encodeBindingRecord(record), TypeError, `missing record.${key}`);
  }
  for (const [key, value] of Object.entries({
    protocolVersion: '1', launchId: '', homeId: false, superproject: 'relative/path',
    role: 'codex-build', phase: 1, grant: null, expiresAt: '2026-02-30T21:00:00Z', unknown: true,
  })) {
    assert.throws(() => encodeBindingRecord(fields({ [key]: value })), TypeError, `malformed record.${key}`);
  }
  assert.throws(() => encodeBindingRecord(fields({ protocolVersion: 2 })), TypeError);
  assert.throws(() => encodeBindingRecord(fields({ expiresAt: '2026-12-06' })), TypeError);

  for (const key of Object.keys(valid.grant)) {
    const grant = { ...valid.grant };
    delete grant[key];
    assert.throws(() => encodeBindingRecord(fields({ grant })), TypeError, `missing grant.${key}`);
  }
  const malformedGrants = [
    { extra: true },
    { paths: { kind: 'other' } },
    { paths: { kind: 'listed' } },
    { paths: { kind: 'listed', list: 'src' } },
    { paths: { kind: 'listed', list: [1] } },
    { paths: { kind: 'listed', list: ['../outside'] } },
    { paths: { kind: 'listed', list: ['/absolute'] } },
    { paths: { kind: 'listed', list: ['.'] } },
    { paths: { kind: 'whole', list: [] } },
    { operations: 'status' },
    { operations: ['diff'] },
    { operations: ['show', 'show'] },
    { operations: Array(1) },
    { target: { kind: 'other' } },
    { target: { kind: 'base' } },
    { target: { kind: 'commit', commit: 'g'.repeat(40) } },
    { target: { kind: 'base', commit: 'a'.repeat(39) } },
    { target: { kind: 'base', commit: `${'a'.repeat(40)}\n` } },
    { target: { kind: 'none', commit: 'a'.repeat(40) } },
    { history: {} },
    { history: { maxCount: 0 } },
    { history: { maxCount: 1.5 } },
    { history: { maxCount: 1, extra: true } },
  ];
  for (const changes of malformedGrants) {
    const grant = { ...valid.grant, ...changes };
    assert.throws(() => encodeBindingRecord(fields({ grant })), TypeError, JSON.stringify(changes));
  }
});

test('decoder refuses malformed or noncanonical bytes even with their matching digest', () => {
  const { bytes, digest } = encodeBindingRecord(fields());
  const text = bytes.toString('utf8');
  const invalidRecords = [
    Buffer.from(`\uFEFF${text}`, 'utf8'),
    Buffer.from('\uFEFF{"protocolVersion":2}', 'utf8'),
    Buffer.concat([bytes, Buffer.from([0xff])]),
    Buffer.from(`${text}\n`, 'utf8'),
    Buffer.from(text.replace('"launchId":', '"launchId":"shadowed","launchId":'), 'utf8'),
    Buffer.from(JSON.stringify(fields({ grant: null })), 'utf8'),
  ];
  for (const invalid of invalidRecords) {
    assert.equal(decodeBindingRecord(invalid, hash(invalid)), 'corrupt-binding');
  }
  assert.equal(decodeBindingRecord(bytes, '0'.repeat(64)), 'corrupt-binding');
  assert.equal(decodeBindingRecord(bytes, digest).launchId, 'launch-1');
});

test('activation publishes the hashed index and both resolver entry points verify the binding', async () => {
  const f = await fixture();
  assert.deepEqual(readIndex(f), {
    protocolVersion: GIT_READ_PROTOCOL,
    launchId: f.record.launchId,
    runDir: f.runDir,
    recordFile: f.recordFile,
    digest: f.digest,
    expiresAt: f.record.expiresAt,
  });
  const expected = { ok: true, record: f.record, digest: f.digest, launchId: f.record.launchId, runDir: f.runDir };
  assert.deepEqual(resolve(f), expected);
  assert.deepEqual(resolveRegisteredBinding({ registration: readIndex(f), expectedHomeId: 'home-1', now: NOW }), expected);
});

test('D31 accepts live and possibly live runs and refuses stale runs', async () => {
  const f = await fixture();
  const registration = readIndex(f);
  const expected = { ok: true, record: f.record, digest: f.digest, launchId: f.record.launchId, runDir: f.runDir };
  for (const [state, processMayBeAlive, result] of [
    ['running', true, expected],
    ['unverified', true, expected],
    ['unverified', false, refused('stale-binding')],
    ['finished', true, refused('stale-binding')],
    ['abandoned', false, refused('stale-binding')],
    [null, null, refused('stale-binding')],
  ]) {
    const liveness = (input) => {
      assert.deepEqual(input, { runDir: f.runDir });
      return { state, processMayBeAlive };
    };
    assert.deepEqual(resolveRegisteredBinding({ registration, expectedHomeId: 'home-1', now: NOW, liveness }), result);
    assert.deepEqual(resolve(f, { liveness }), result);
  }
});

test('D31 checks liveness after verifying the binding', async () => {
  const f = await fixture();
  const liveness = () => assert.fail('Liveness must follow binding verification');
  assert.deepEqual(resolve(f, { expectedHomeId: 'other-home', liveness }), refused('home-mismatch'));
  assert.deepEqual(resolve(f, { now: EXPIRES, liveness }), refused('expired-binding'));
});

test('resolver distinguishes malformed tokens and missing registrations', async () => {
  const f = await fixture();
  for (const token of [null, '../../outside', 'A'.repeat(42), `${'A'.repeat(42)}B`, `${f.token}\n`]) {
    assert.deepEqual(resolve(f, { token }), refused('bad-binding'));
  }
  fs.unlinkSync(f.registrationFile);
  assert.deepEqual(resolve(f), refused('unknown-binding'));
});

test('resolver refuses corrupt registrations, record bytes and digests', async () => {
  const invalidJson = await fixture({ launchId: 'launch-\uFFFD' });
  const registration = fs.readFileSync(invalidJson.registrationFile, 'utf8');
  const [beforeInvalidByte, afterInvalidByte] = registration.split('launch-\uFFFD');
  const invalidRegistrations = [
    Buffer.from('{', 'utf8'),
    Buffer.from(`\uFEFF${registration}`, 'utf8'),
    Buffer.concat([Buffer.from(`${beforeInvalidByte}launch-`, 'utf8'), Buffer.from([0xff]),
      Buffer.from(afterInvalidByte, 'utf8')]),
  ];
  for (const invalid of invalidRegistrations) {
    fs.writeFileSync(invalidJson.registrationFile, invalid);
    assert.deepEqual(resolve(invalidJson), refused('corrupt-binding'));
  }

  const invalidShape = await fixture();
  changeIndex(invalidShape, { extra: true });
  assert.deepEqual(resolve(invalidShape), refused('corrupt-binding'));
  fs.writeFileSync(invalidShape.registrationFile, '"unknown-binding"', 'utf8');
  assert.deepEqual(resolve(invalidShape), refused('corrupt-binding'));

  const invalidRecord = await fixture();
  const bytes = fs.readFileSync(invalidRecord.recordFile);
  bytes[bytes.length - 1] = ' '.charCodeAt(0);
  fs.writeFileSync(invalidRecord.recordFile, bytes);
  assert.deepEqual(resolve(invalidRecord), refused('corrupt-binding'));
  fs.unlinkSync(invalidRecord.recordFile);
  assert.deepEqual(resolve(invalidRecord), refused('corrupt-binding'));

  const invalidDigest = await fixture();
  changeIndex(invalidDigest, { digest: '0'.repeat(64) });
  assert.deepEqual(resolve(invalidDigest), refused('corrupt-binding'));
});

test('resolver refuses a record physically outside the run through traversal or a directory link', async () => {
  const f = await fixture();
  const sibling = path.join(f.root, 'run-sibling');
  fs.mkdirSync(sibling);
  fs.copyFileSync(f.recordFile, path.join(sibling, 'git-binding.json'));
  changeIndex(f, { recordFile: `${f.runDir}${path.sep}..${path.sep}run-sibling${path.sep}git-binding.json` });
  assert.deepEqual(resolve(f), refused('corrupt-binding'));

  const link = path.join(f.runDir, 'outside');
  fs.symlinkSync(sibling, link, process.platform === 'win32' ? 'junction' : 'dir');
  changeIndex(f, { recordFile: path.join(link, 'git-binding.json') });
  assert.deepEqual(resolve(f), refused('corrupt-binding'));
});

test('resolver distinguishes protocol and installed-home mismatches', async () => {
  const f = await fixture({ homeId: 'home-2' });
  assert.deepEqual(resolve(f), refused('home-mismatch'));
  changeIndex(f, { protocolVersion: 2 });
  assert.deepEqual(resolve(f, { expectedHomeId: 'home-2' }), refused('protocol-mismatch'));

  const record = await fixture();
  const bytes = Buffer.from(JSON.stringify({ ...record.record, protocolVersion: 2 }), 'utf8');
  fs.writeFileSync(record.recordFile, bytes);
  changeIndex(record, { digest: hash(bytes) });
  assert.deepEqual(resolve(record), refused('protocol-mismatch'));
});

test('resolver refuses inconsistent launch IDs and expiries, and expires at the deadline', async () => {
  const f = await fixture();
  assert.deepEqual(resolve(f, { now: Date.parse(EXPIRES) }), refused('expired-binding'));
  assert.deepEqual(resolve(f, { now: '2026-12-06T21:00:00.001Z' }), refused('expired-binding'));
  changeIndex(f, { expiresAt: '2026-12-06T22:00:00.000Z' });
  assert.deepEqual(resolve(f), refused('corrupt-binding'));
  changeIndex(f, { expiresAt: EXPIRES, launchId: 'different-launch' });
  assert.deepEqual(resolve(f), refused('corrupt-binding'));
});

test('retirement removes its registration and is idempotent', async () => {
  const f = await fixture();
  const args = { stateDir: f.stateDir, launchId: f.record.launchId, now: NOW };
  await retireLaunch(args);
  await retireLaunch(args);
  assert.deepEqual(resolve(f), refused('unknown-binding'));
  assert.ok(fs.existsSync(f.recordFile));
});

test('the 32-byte token is hashed and absent from all registry and run files', async () => {
  const f = await fixture();
  assert.equal(Buffer.from(f.token, 'base64url').length, 32);
  assert.equal(tokenKey(f.token), hash(f.token));
  assert.ok(tokenKey(newBindingToken()) !== tokenKey(f.token));

  for (const folder of [f.registryDir, f.runDir]) {
    for (const file of fs.readdirSync(folder, { recursive: true })) {
      assert.equal(file.includes(f.token), false);
      const location = path.join(folder, file);
      if (fs.statSync(location).isFile()) {
        assert.equal(fs.readFileSync(location).includes(Buffer.from(f.token, 'utf8')), false);
      }
    }
  }
});
