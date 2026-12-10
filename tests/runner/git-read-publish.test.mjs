import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { AGENTS } from '../../src/home/lib/agents.mjs';
import { parseJsonText } from '../../src/home/lib/json-file.mjs';
import { directoryDigest } from '../../src/home/lib/kernel-lock.mjs';
import { GIT_READ_PROTOCOL, decodeBindingRecord } from '../../src/home/lib/runner/git-binding.mjs';
import {
  GIT_READ_EXPIRY_FALLBACK_MINUTES,
  GIT_READ_EXPIRY_GRACE_MINUTES,
  GIT_READ_RECORD_FILE,
  publishGitReadBinding,
} from '../../src/home/lib/runner/git-read-publish.mjs';
import { workerOrder } from '../../src/home/lib/runner/worker-order.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const REVIEW_AGENT = Object.keys(AGENTS).find((agent) => AGENTS[agent].role === 'review');
const NOW = new Date('2026-12-06T20:00:00.000Z');
const GRANT = {
  paths: { kind: 'listed', list: ['docs'] },
  operations: ['status', 'diff-head'],
  target: { kind: 'uncommitted' },
  history: null,
};

function fixture() {
  const root = makeTempTree('git-read-publish-');
  const repo = path.join(root, 'repo');
  const repoRoot = path.join(root, 'repo-alias');
  const homeRoot = path.join(root, 'home');
  const runDir = path.join(root, 'run');
  for (const dir of [repo, homeRoot, runDir]) fs.mkdirSync(dir);
  execFileSync('git', ['init', '--quiet'], { cwd: repo });
  fs.symlinkSync(repo, repoRoot, 'junction');
  return {
    runDir,
    grant: GRANT,
    agent: REVIEW_AGENT,
    repoRoot,
    budgetMinutes: 25,
    now: NOW,
    homeRoot,
  };
}

test('a null grant leaves the allocated run folder empty', () => {
  const runDir = makeTempTree('git-read-publish-empty-');
  assert.equal(publishGitReadBinding({ runDir, grant: null }), null);
  assert.deepEqual(fs.readdirSync(runDir), []);
});

test('D32 publishes canonical bytes and D33 includes the shutdown grace', () => {
  const input = { ...fixture(), phase: 'review' };
  const expectedHomeId = directoryDigest(input.homeRoot);
  const published = publishGitReadBinding({ ...input, expectedHomeId });
  const { launchId, digest, recordFile, expiresAt } = published;
  assert.match(launchId, /^[0-9a-f]{32}$/);
  assert.equal(GIT_READ_RECORD_FILE, 'git-evidence-binding.json');
  assert.equal(recordFile, path.join(input.runDir, GIT_READ_RECORD_FILE));
  assert.equal(GIT_READ_EXPIRY_GRACE_MINUTES, 10);
  assert.equal(expiresAt, '2026-12-06T20:35:00.000Z');
  const bytes = fs.readFileSync(recordFile);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
  assert.deepEqual(decodeBindingRecord(bytes, digest), {
    protocolVersion: GIT_READ_PROTOCOL,
    launchId,
    homeId: expectedHomeId,
    superproject: fs.realpathSync.native(input.repoRoot),
    role: REVIEW_AGENT,
    phase: input.phase,
    grant: GRANT,
    expiresAt,
  });
});

test('D39 rejects a different preflight home ID before writing a binding', () => {
  const input = fixture();
  const homeId = directoryDigest(input.homeRoot);
  const expectedHomeId = 'different-preflight-home';
  assert.throws(() => publishGitReadBinding({ ...input, expectedHomeId }),
    ({ message }) => message.includes(expectedHomeId) && message.includes(homeId));
  assert.deepEqual(fs.readdirSync(input.runDir), []);
});

test('D33 uses a finite expiry for absent or invalid budgets and each launch gets its own ID', () => {
  const input = fixture();
  const first = publishGitReadBinding(input);
  assert.equal(GIT_READ_EXPIRY_FALLBACK_MINUTES, 240);
  for (const budgetMinutes of [undefined, 0, -1, Infinity, NaN, '25']) {
    const runDir = makeTempTree('git-read-publish-fallback-');
    const { launchId, digest, recordFile, expiresAt } = publishGitReadBinding({ ...input, runDir, budgetMinutes });
    assert.notEqual(launchId, first.launchId);
    assert.equal(expiresAt, '2026-12-07T00:00:00.000Z');
    assert.equal(decodeBindingRecord(fs.readFileSync(recordFile), digest).phase, null);
  }
});

test('a missing home prevents publication', () => {
  const input = fixture();
  const homeRoot = path.join(input.homeRoot, 'missing');
  assert.throws(() => publishGitReadBinding({ ...input, homeRoot }), /home does not exist/);
  assert.deepEqual(fs.readdirSync(input.runDir), []);
});

test('D32 refuses publication when the bytes read back do not match the digest', (context) => {
  const input = fixture();
  const recordFile = path.join(input.runDir, GIT_READ_RECORD_FILE);
  const readFileSync = fs.readFileSync;
  context.mock.method(fs, 'readFileSync', (file, ...options) => {
    const bytes = readFileSync(file, ...options);
    return file === recordFile ? Buffer.concat([bytes, Buffer.from('\n')]) : bytes;
  });
  assert.throws(() => publishGitReadBinding(input), /failed verification: corrupt-binding/);
});

test('the serialized worker order carries the binding reference and frozen delivery without the key', () => {
  const { launchId, digest, recordFile, expiresAt } = publishGitReadBinding(fixture());
  const delivery = { enabled: false, preflight_outcome: 'skipped', preflight_home_id: null };
  const gitRead = { launchId, digest, recordFile, expiresAt, delivery, token: 'must-stay-out' };
  assert.equal(workerOrder({ agent: REVIEW_AGENT, gitRead }).git_read.delivery, delivery);
  const serialized = JSON.stringify(workerOrder({ agent: REVIEW_AGENT, gitRead }));
  assert.deepEqual(parseJsonText('worker.json', serialized).git_read, {
    launch_id: launchId,
    digest,
    record_file: recordFile,
    expires_at: expiresAt,
    delivery,
  });
  assert.doesNotMatch(serialized, /"token"\s*:/);
  assert.equal(workerOrder({ agent: REVIEW_AGENT, gitRead: { ...gitRead, delivery: undefined } }).git_read.delivery, null);
  assert.equal(workerOrder({ agent: REVIEW_AGENT }).git_read, null);
  assert.equal(workerOrder({ agent: REVIEW_AGENT, gitRead: null }).git_read, null);
});
