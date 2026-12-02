/** Guards OW-098 D17 record validation and the distinction between absent, damaged, and unreadable evidence. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readRecordFact } from '../../src/home/lib/meta/record-fact.mjs';
import { READER_REASON, readRunRepositoryIdentity } from '../../src/home/lib/meta/run-repository-identity.mjs';
import { git } from '../../src/home/lib/runner/git-state.mjs';
import {
  captureRepositoryIdentity, IDENTITY_REASON, publishRepositoryIdentity, REPOSITORY_IDENTITY_FILE,
} from '../../src/home/lib/runner/repository-identity.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const posixDir = '/old-machine/projects/../repo/.git';
const windowsDir = 'Z:\\old-machine\\projects\\repo\\.git';
const sha1 = 'a'.repeat(40);
const sha256 = 'b'.repeat(64);
const valueRecord = { version: 1, gitCommonDir: posixDir, rootCommits: [sha1, sha256], reason: null };
const reasonRecord = { version: 1, gitCommonDir: null, rootCommits: null, reason: IDENTITY_REASON.NOT_A_REPOSITORY };

function fixture(t) {
  const root = makeTempTree('run-repository-identity-');
  t.after(() => removeTempTree(root));
  const runDir = path.join(root, 'run');
  fs.mkdirSync(runDir);
  const identityFile = path.join(runDir, REPOSITORY_IDENTITY_FILE);
  const statusFile = path.join(runDir, 'status.json');
  const read = () => readRunRepositoryIdentity({ runDir, statusFact: readRecordFact(statusFile) });
  return { root, runDir, identityFile, statusFile, read };
}

function assertIdentity(actual, expected) {
  assert.deepEqual(actual, expected);
  assert.ok(Object.isFrozen(actual));
  if (Array.isArray(actual.rootCommits)) assert.ok(Object.isFrozen(actual.rootCommits));
}

function assertReaderReason(actual, reason) {
  assertIdentity(actual, { version: null, gitCommonDir: null, rootCommits: null, reason });
}

test('reader reasons are frozen and stable', () => {
  assert.deepEqual(READER_REASON, {
    LEGACY: 'legacy', MISSING: 'missing', UNDETERMINED: 'undetermined',
    UNREADABLE: 'unreadable', INVALID: 'invalid', UNSUPPORTED_VERSION: 'unsupported_version',
  });
  assert.ok(Object.isFrozen(READER_REASON));
});

for (const [label, record] of [
  ['a POSIX path and sorted full root IDs', valueRecord],
  ['a Windows path', { ...valueRecord, gitCommonDir: windowsDir }],
  ['an empty root list', { ...valueRecord, rootCommits: [] }],
  ['Git unavailable', { ...reasonRecord, reason: IDENTITY_REASON.GIT_UNAVAILABLE }],
  ['outside a repository', reasonRecord],
  ['shallow history', { ...reasonRecord, reason: IDENTITY_REASON.SHALLOW_HISTORY }],
  ['shallow history with a path', { ...reasonRecord, reason: IDENTITY_REASON.SHALLOW_HISTORY, gitCommonDir: posixDir }],
  ['probe failure', { ...reasonRecord, reason: IDENTITY_REASON.PROBE_FAILED }],
  ['probe failure with a path', { ...reasonRecord, reason: IDENTITY_REASON.PROBE_FAILED, gitCommonDir: windowsDir }],
]) {
  test(`returns frozen stored values for ${label}`, (t) => {
    const { identityFile, read } = fixture(t);
    fs.writeFileSync(identityFile, JSON.stringify(record), 'utf8');
    assertIdentity(read(), record);
  });
}

for (const [label, record] of [
  ['extra key', { ...valueRecord, extra: true }],
  ['missing reason', { ...valueRecord, reason: undefined }],
  ['missing path', { ...valueRecord, gitCommonDir: undefined }],
  ['missing roots', { ...valueRecord, rootCommits: undefined }],
  ['unsorted roots', { ...valueRecord, rootCommits: [sha256, sha1] }],
  ['duplicate roots', { ...valueRecord, rootCommits: [sha1, sha1] }],
  ['upper-case ID', { ...valueRecord, rootCommits: [sha1.toUpperCase()] }],
  ['short ID', { ...valueRecord, rootCommits: [sha1.slice(1)] }],
  ['non-hex ID', { ...valueRecord, rootCommits: ['g'.repeat(40)] }],
  ['non-string ID', { ...valueRecord, rootCommits: [[sha1]] }],
  ['roots as a string', { ...valueRecord, rootCommits: sha1 }],
  ['relative path', { ...valueRecord, gitCommonDir: 'repo/.git' }],
  ['non-string path', { ...valueRecord, gitCommonDir: 1 }],
  ['value with null path', { ...valueRecord, gitCommonDir: null }],
  ['value with null roots', { ...valueRecord, rootCommits: null }],
  ['reason with roots', { ...reasonRecord, rootCommits: [] }],
  ['not_a_repository with path', { ...reasonRecord, gitCommonDir: posixDir }],
  ['git_unavailable with path', { ...reasonRecord, reason: IDENTITY_REASON.GIT_UNAVAILABLE, gitCommonDir: posixDir }],
  ['unknown reason', { ...reasonRecord, reason: 'unknown' }],
  ['non-string reason', { ...reasonRecord, reason: false }],
]) {
  test(`rejects a v1 record with ${label}`, (t) => {
    const { identityFile, read } = fixture(t);
    fs.writeFileSync(identityFile, JSON.stringify(record), 'utf8');
    assertReaderReason(read(), 'invalid');
  });
}

for (const [text, reason] of [
  ['{', 'invalid'],
  ['null', 'invalid'],
  ['[]', 'invalid'],
  ['"identity"', 'invalid'],
  ['1', 'invalid'],
  ['true', 'invalid'],
  ['{"version":2,"futureField":true}', 'unsupported_version'],
  ['{"version":"1"}', 'unsupported_version'],
  ['{}', 'unsupported_version'],
]) {
  test(`classifies identity text ${text} as ${reason}`, (t) => {
    const { identityFile, read } = fixture(t);
    fs.writeFileSync(identityFile, text, 'utf8');
    assertReaderReason(read(), reason);
  });
}

test('an identity directory is unreadable even when the status expects an identity', (t) => {
  const { identityFile, statusFile, read } = fixture(t);
  fs.mkdirSync(identityFile);
  fs.writeFileSync(statusFile, '{"repository_identity_expected":true}', 'utf8');
  assertReaderReason(read(), 'unreadable');
});

for (const [label, statusText, reason] of [
  ['expected', '{"repository_identity_expected":true}', 'missing'],
  ['no flag', '{}', 'legacy'],
  ['false flag', '{"repository_identity_expected":false}', 'legacy'],
  ['string flag', '{"repository_identity_expected":"true"}', 'legacy'],
  ['absent status', null, 'undetermined'],
  ['invalid status', '{', 'undetermined'],
  ['unreadable status', 'directory', 'undetermined'],
]) {
  test(`an absent identity with ${label} is ${reason}`, (t) => {
    const { statusFile, read } = fixture(t);
    if (statusText === 'directory') fs.mkdirSync(statusFile);
    else if (statusText !== null) fs.writeFileSync(statusFile, statusText, 'utf8');
    assertReaderReason(read(), reason);
  });
}

test('an absent identity uses the caller status fact even if the status file has changed', (t) => {
  const { runDir, statusFile } = fixture(t);
  fs.writeFileSync(statusFile, '{"repository_identity_expected":true}', 'utf8');
  const statusFact = readRecordFact(statusFile);
  fs.writeFileSync(statusFile, '{}', 'utf8');
  assertReaderReason(readRunRepositoryIdentity({ runDir, statusFact }), 'missing');
});

test('a real Git capture round-trips through publication unchanged', (t) => {
  const { root, runDir, statusFile, read } = fixture(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  env.GIT_CONFIG_GLOBAL = path.join(root, 'absent-config');
  env.GIT_CONFIG_NOSYSTEM = '1';

  function runGit(...args) {
    const result = git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], env);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout.trim();
  }
  runGit('init', '--quiet', '--initial-branch=main', '--object-format=sha1');
  runGit('commit', '--quiet', '--allow-empty', '-m', 'fixture');
  const captured = captureRepositoryIdentity(repo, { baseEnv: env });
  assert.deepEqual(captured, {
    version: 1, gitCommonDir: fs.realpathSync(path.join(repo, '.git')), rootCommits: [runGit('rev-parse', 'HEAD')], reason: null,
  });

  fs.writeFileSync(statusFile, '{"repository_identity_expected":true}', 'utf8');
  publishRepositoryIdentity(runDir, captured);
  assertIdentity(read(), captured);
});
