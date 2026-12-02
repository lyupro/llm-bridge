/** Guards startup record publication and failure boundaries under OW-098 D17/D18. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { git } from '../../src/home/lib/runner/git-state.mjs';
import { REPOSITORY_IDENTITY_FILE } from '../../src/home/lib/runner/repository-identity.mjs';
import { isRunId, markRunDirPath, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { registerRunAttempt } from '../../src/home/lib/runner/run-registration.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const RECORDS = ['status.json', RUN_ID_FILE, REPOSITORY_IDENTITY_FILE];

function fixture(t) {
  const root = makeTempTree('run-registration-');
  t.after(() => removeTempTree(root));
  const repoRoot = path.join(root, 'repo');
  const runDir = markRunDirPath(path.join(root, '2026-12-02_182000_fixture'));
  fs.mkdirSync(repoRoot);
  fs.mkdirSync(runDir);

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  env.GIT_CONFIG_GLOBAL = path.join(root, 'absent-config');
  env.GIT_CONFIG_NOSYSTEM = '1';
  function runGit(...args) {
    const result = git(repoRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
      '-c', 'commit.gpgsign=false', ...args], env);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout.trim();
  }

  runGit('init', '--quiet');
  runGit('commit', '--quiet', '--allow-empty', '-m', 'fixture root');
  const rootCommit = runGit('rev-parse', 'HEAD');
  const status = { state: 'running', repo: repoRoot, agent: 'codex-build' };
  return { input: { runDir, repoRoot, status }, rootCommit };
}

function readRecord(runDir, name) {
  return JSON.parse(fs.readFileSync(path.join(runDir, name), 'utf8'));
}

test('registers the reserved folder in status, ID, identity order', (t) => {
  const { input, rootCommit } = fixture(t);
  const { runDir, repoRoot, status } = input;
  const originalStatus = Object.entries(status);
  const published = [];
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (path.dirname(to) === runDir) published.push(path.basename(to));
  });

  const result = registerRunAttempt(input);

  assert.deepEqual(published, RECORDS);
  assert.deepEqual(fs.readdirSync(runDir).sort(), [...RECORDS].sort());
  assert.deepEqual(Object.entries(status), originalStatus);
  assert.deepEqual(Object.entries(readRecord(runDir, 'status.json')), [
    ...originalStatus, ['repository_identity_expected', true],
  ]);
  assert.ok(Object.isFrozen(result));
  assert.ok(isRunId(result.runId));
  assert.deepEqual(result, { runId: result.runId });
  assert.deepEqual(readRecord(runDir, RUN_ID_FILE), { version: 1, runId: result.runId });
  assert.deepEqual(readRecord(runDir, REPOSITORY_IDENTITY_FILE), {
    version: 1,
    gitCommonDir: fs.realpathSync(path.join(repoRoot, '.git')),
    rootCommits: [rootCommit],
    reason: null,
  });
});

for (const [index, record] of RECORDS.entries()) {
  test(`propagates a ${record} publication failure and leaves only earlier records`, (t) => {
    const { input } = fixture(t);
    const failure = Object.assign(new Error(`injected ${record} publication failure`), { code: 'EIO' });
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === path.join(input.runDir, record)) throw failure;
      rename(from, to);
    });

    assert.throws(() => registerRunAttempt(input), (error) => error === failure);
    assert.deepEqual(fs.readdirSync(input.runDir).sort(), RECORDS.slice(0, index).sort());
  });
}

test('a second registration preserves the first ID record byte for byte', (t) => {
  const { input } = fixture(t);
  registerRunAttempt(input);
  const idPath = path.join(input.runDir, RUN_ID_FILE);
  const originalId = fs.readFileSync(idPath);

  assert.throws(() => registerRunAttempt(input), /Run ID already exists/);
  assert.deepEqual(fs.readFileSync(idPath), originalId);
});

test('registration requires a folder already reserved by the caller', (t) => {
  const { input } = fixture(t);
  const runDir = markRunDirPath(path.join(path.dirname(input.runDir), '2026-12-02_182001_unreserved'));

  assert.throws(() => registerRunAttempt({ ...input, runDir }), { code: 'ENOENT' });
  assert.equal(fs.existsSync(runDir), false);
});
