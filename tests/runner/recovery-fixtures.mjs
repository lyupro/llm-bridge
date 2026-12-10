/** Shared fixtures for automatic recovery reservation tests. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git } from '../../src/home/lib/runner/git-state.mjs';

const THREAD = '12345678-1234-1234-1234-123456789abc';
const STOPPED_AT = '2026-10-16T10:00:00.000Z';
const RESERVED_AT = '2026-10-17T12:00:00.000Z';
const PROFILE = { model: 'frozen-test-model', effort: 'high', speed: 'fast' };
const IDENTITY = 'repository-identity.json';
const json = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const put = (dir, name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value), 'utf8');
const patch = (dir, name, value) => put(dir, name, { ...json(dir, name), ...value });
const directories = (root) => fs.readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();

function parentRun(root, name = 'parent', repo = root) {
  const parentDir = path.join(root, name);
  fs.mkdirSync(parentDir);
  const meta = {
    continuation_eligibility: { automatic: { allowed: true } }, session_id: THREAD,
    stop: { session: { last_record_at: STOPPED_AT } },
    situation: { kind: 'silent-stall-candidate', silence_ms: 123456 },
  };
  put(parentDir, 'status.json', {
    state: 'finished', pid: 1, runner_pid: 2, launcher_pid: 3, process_started_at: 4,
    agent: 'codex-advisor', slug: name, order_id: 'recovery-order', phase: 'advise',
    task_hash: 'frozen-task-hash', task_hash_scheme: 'frozen-scheme', repo,
    advice: { frozen: true }, continues: 'chain-root', continued_from: 'previous',
    sandbox_probe: { granted: true }, started_at: '2026-10-16T09:00:00.000Z',
    retry_of: 'old-retry', retention: { days: 7 }, finished_at: STOPPED_AT, status: 'FAIL',
  });
  put(parentDir, 'worker.json', {
    agent: 'codex-advisor', slug: name, order_id: 'recovery-order', repo,
    is_git_repo: true, launcher_pid: 100, phase: 'advise', budget_minutes: 25,
    silence_policy: { enabled: true, frozen: 'silence' },
    recovery_policy: { budget_ms: 1102000, frozen: 'recovery' },
    scope_new: ['frozen/path'], profile: PROFILE, args: ['old'],
  });
  put(parentDir, 'meta.json', meta);
  fs.writeFileSync(path.join(parentDir, 'events.jsonl'),
    JSON.stringify({ type: 'thread.started', thread_id: THREAD }) + '\n', 'utf8');
  fs.writeFileSync(path.join(parentDir, 'task.md'), '# Frozen task - caf\u00e9 \u65e5\u672c\u8a9e.  \n', 'utf8');
  fs.writeFileSync(path.join(parentDir, 'schema.json'), '{\r\n "type": "object"\r\n}\r\n', 'utf8');
  fs.writeFileSync(path.join(parentDir, 'advisor-task.json'), '{ "question": "frozen" }\n', 'utf8');
  fs.writeFileSync(path.join(parentDir, 'env.json'), '\ufeff{\r\n "hooks": true, "plugins": false\r\n}\r\n', 'utf8');
  return { parentDir, meta, platform: 'linux', now: () => new Date(RESERVED_AT),
    readSession: ({ threadId, startedAt, referenceAt }) => {
      assert.equal(threadId, THREAD);
      assert.equal(startedAt, json(parentDir, 'status.json').started_at);
      assert.equal(referenceAt, null);
      return { state: 'observed', last_record_at: STOPPED_AT };
    } };
}

function unchanged(root, options, beforeDirs, beforeStatus) {
  assert.deepEqual(directories(root), beforeDirs);
  assert.deepEqual(fs.readFileSync(path.join(options.parentDir, 'status.json')), beforeStatus);
}

function runGit(repo, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  env.GIT_CONFIG_GLOBAL = path.join(path.dirname(repo), 'absent-git-config');
  env.GIT_CONFIG_NOSYSTEM = '1';
  const result = git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'commit.gpgsign=false', ...args], env);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout.trim();
}

function initRepository(tree, name) {
  const repo = path.join(tree, name);
  fs.mkdirSync(repo);
  runGit(repo, 'init', '--quiet', '--initial-branch=main');
  return repo;
}

export {
  THREAD, STOPPED_AT, RESERVED_AT, PROFILE, IDENTITY, json, put, patch, directories,
  parentRun, unchanged, runGit, initRepository,
};
