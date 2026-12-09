import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { makeTempTree } from '../temp-tree.mjs';
import { probeProcessStart } from '../../src/home/lib/process-identity.mjs';
import {
  GIT_READ_PROTOCOL,
  activateBinding,
  encodeBindingRecord,
  newBindingToken,
  resolveBinding,
} from '../../src/home/lib/runner/git-binding.mjs';
import { gitRead } from '../../src/home/lib/runner/git-read.mjs';

const NOW = new Date('2026-12-06T20:00:00.000Z');
const EXPIRES = '2026-12-06T21:00:00.000Z';
const HOME_ID = 'git-read-test-home';
const OPERATIONS = ['status', 'diff-head', 'diff-base', 'show', 'log'];

let root;
let repo;
let base;
let head;
let worker;

function git(...args) {
  return execFileSync('git', [
    '-c', 'user.name=Git read test', '-c', 'user.email=git-read@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args,
  ], { cwd: repo, encoding: 'utf8' }).trim();
}

function write(file, value) {
  fs.writeFileSync(path.join(repo, file), `${value}\n`, 'utf8');
}

before(() => {
  worker = { pid: process.pid, processStartedAt: probeProcessStart(process.pid) };
  root = makeTempTree('git-read-');
  repo = path.join(root, 'worktree');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  git('init', '--quiet');
  write('src/feature.txt', 'initial');
  write('src/second.txt', 'initial');
  write('outside.txt', 'initial');
  git('add', '.');
  git('commit', '--quiet', '-m', 'Initial commit');
  base = git('rev-parse', 'HEAD');
  write('src/feature.txt', 'committed change');
  git('add', '.');
  git('commit', '--quiet', '-m', 'Feature commit');
  head = git('rev-parse', 'HEAD');
  write('src/feature.txt', 'working change');
  write('src/second.txt', 'second working change');
  write('outside.txt', 'outside working change');
});

async function activate(grant = {}, state = 'running') {
  const stateDir = path.join(root, 'state');
  const runDir = makeTempTree('git-read-run-');
  const recordFile = path.join(runDir, 'git-binding.json');
  const token = newBindingToken();
  const launchId = path.basename(runDir);
  const record = {
    protocolVersion: GIT_READ_PROTOCOL,
    launchId,
    homeId: HOME_ID,
    superproject: repo,
    role: 'codex-review',
    phase: null,
    grant: {
      paths: { kind: 'listed', list: ['src'] },
      operations: OPERATIONS,
      target: { kind: 'uncommitted' },
      history: { maxCount: 1 },
      ...grant,
    },
    expiresAt: EXPIRES,
  };
  const { bytes, digest } = encodeBindingRecord(record);
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({ state, pid: process.pid }), 'utf8');
  fs.writeFileSync(recordFile, bytes);
  await activateBinding({ stateDir, token, runDir, recordFile, digest, launchId, expiresAt: EXPIRES, worker });
  return { stateDir, token, receipt: { launchId, digest, protocolVersion: GIT_READ_PROTOCOL } };
}

function read({ stateDir, token }, operation, options = {}) {
  return gitRead({ stateDir, token, expectedHomeId: HOME_ID, now: NOW, cwd: repo, operation, ...options });
}

function assertEvidence(binding, operation, options, pattern) {
  const result = read(binding, operation, options);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(result.output, pattern);
  assert.deepEqual(result, { ok: true, operation, output: result.output, receipt: binding.receipt });
  return result.output;
}

function refusal(binding, operation, reason) {
  const result = { ok: false, outcome: 'git-evidence-unavailable', operation, reason };
  if (binding) result.receipt = binding.receipt;
  return result;
}

function assertRefusal(binding, operation, reason, options = {}) {
  const evidence = () => assert.fail('A refused request must not reach Git evidence');
  assert.deepEqual(read(binding, operation, { ...options, evidence }), refusal(binding, operation, reason));
}

test('returns Git evidence and the launch receipt for each admitted operation', async () => {
  const uncommitted = await activate();
  const status = assertEvidence(uncommitted, 'status', {}, / M src\/feature\.txt\0/);
  assert.doesNotMatch(status, /outside\.txt/);
  assertEvidence(uncommitted, 'diff-head', {}, /^\+working change$/m);
  const diff = assertEvidence(await activate({ target: { kind: 'base', commit: base } }), 'diff-base', {}, /^\+committed change$/m);
  assert.doesNotMatch(diff, /working change/);
  assertEvidence(await activate({ target: { kind: 'commit', commit: head } }), 'show', { operands: { commit: head } },
    new RegExp(`^commit ${head}$`, 'm'));
  const log = assertEvidence(uncommitted, 'log', { operands: { count: 1 } }, /^.+ Feature commit\r?$/m);
  assert.equal(log.trim(), `${head} Feature commit`);
});

test('allows an unpinned show only under a none target and delegates commit validation', async () => {
  const binding = await activate({ target: { kind: 'none' } });
  assertEvidence(binding, 'show', { operands: { commit: 'HEAD' } }, /Feature commit/);
  assert.deepEqual(read(binding, 'show', { operands: { commit: 'missing-revision' } }),
    refusal(binding, 'show', 'unknown-commit'));
});

test('allows a subdirectory cwd and rejects sibling prefixes, escaping directory links and missing directories', async () => {
  const binding = await activate();
  const sibling = `${repo}-sibling`;
  const link = path.join(repo, 'outside-link');
  fs.mkdirSync(sibling);
  fs.symlinkSync(sibling, link, process.platform === 'win32' ? 'junction' : 'dir');
  assertEvidence(binding, 'status', { cwd: path.join(repo, 'src') }, /src\/feature\.txt/);
  for (const cwd of [sibling, link, path.join(root, 'missing')]) {
    assertRefusal(binding, 'status', 'cwd-outside-binding', { cwd });
  }
});

test('checks cwd and operation before authorizing a target or invoking Git', async () => {
  const binding = await activate({ operations: ['status'] });
  assertRefusal(binding, 'diff-base', 'cwd-outside-binding', { cwd: root });
  assertRefusal(binding, 'diff-base', 'operation-not-granted');
});

test('refuses each operation when its target or history falls outside the grant', async () => {
  const uncommitted = await activate();
  const withoutTargetOrHistory = await activate({ target: { kind: 'none' }, history: null });
  const pinnedCommit = await activate({ target: { kind: 'commit', commit: head } });
  assertRefusal(uncommitted, 'diff-base', 'target-not-granted');
  assertRefusal(withoutTargetOrHistory, 'status', 'target-not-granted');
  assertRefusal(withoutTargetOrHistory, 'diff-head', 'target-not-granted');
  assertRefusal(uncommitted, 'show', 'target-not-granted', { operands: { commit: head } });
  assertRefusal(pinnedCommit, 'show', 'target-not-granted', { operands: { commit: base } });
  assertRefusal(withoutTargetOrHistory, 'log', 'target-not-granted', { operands: { count: 1 } });
  assertRefusal(uncommitted, 'log', 'target-not-granted', { operands: { count: 2 } });
  assertRefusal(uncommitted, 'log', 'target-not-granted', { operands: { count: 1.5 } });
});

test('refuses a caller-supplied diff base even when it matches the frozen base', async () => {
  const binding = await activate({ target: { kind: 'base', commit: base } });
  assertRefusal(binding, 'diff-base', 'bad-operand', { operands: { base } });
});

test('refuses a stale binding before cwd validation and without a receipt', async () => {
  const binding = await activate({}, 'finished');
  const evidence = () => assert.fail('A stale binding must not reach Git evidence');
  assert.deepEqual(read(binding, 'status', { cwd: root, evidence }), refusal(null, 'status', 'stale-binding'));
});

test('lets the evidence handler narrow path scope and refuse widening with a receipt', async () => {
  const binding = await activate();
  const narrowed = assertEvidence(binding, 'status', { operands: { paths: ['src/feature.txt'] } }, /src\/feature\.txt/);
  assert.doesNotMatch(narrowed, /second\.txt|outside\.txt/);
  assert.deepEqual(read(binding, 'status', { operands: { paths: ['outside.txt'] } }),
    refusal(binding, 'status', 'path-outside-scope'));
});

test('passes the frozen base and path grant to injected evidence after injected resolution', async () => {
  const binding = await activate({ target: { kind: 'base', commit: base } });
  const limits = { maxBytes: 512, timeoutMs: 2000 };
  const operands = { paths: ['src/feature.txt'] };
  const resolve = (args) => {
    assert.deepEqual(args, { stateDir: binding.stateDir, token: binding.token, expectedHomeId: HOME_ID, now: NOW });
    return resolveBinding(args);
  };
  const evidence = (args) => {
    assert.deepEqual(args, {
      repo, paths: { kind: 'listed', list: ['src'] }, operation: 'diff-base',
      operands: { base, paths: operands.paths }, limits,
    });
    return { ok: true, operation: 'diff-base', output: 'test evidence' };
  };
  assertEvidence(binding, 'diff-base', { operands, limits, resolve, evidence }, /^test evidence$/);
});
