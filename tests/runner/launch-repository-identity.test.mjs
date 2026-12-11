/** Guards OW-098 D17/D18 registration and preservation on attach. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { firstStdoutReceiptDir, receiptRunId } from '../../src/home/lib/run-receipts.mjs';
import { git } from '../../src/home/lib/runner/git-state.mjs';
import { isMarkedRunDirName, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';
import { mockedLauncher } from './pre-start-fixtures.mjs';

const IDENTITY = 'repository-identity.json';
const RECEIPTS_MODULE = new URL('../../src/home/lib/run-receipts.mjs', import.meta.url).href;
const RUN_ID_MODULE = new URL('../../src/home/lib/runner/run-id.mjs', import.meta.url).href;
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const readIdentity = (dir) => fs.readFileSync(path.join(dir, IDENTITY));

function fixture() {
  const root = makeTempTree('launch-repository-identity-');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codex-home');
  const runs = path.join(root, 'runs');
  for (const dir of [repo, home, codexHome]) fs.mkdirSync(dir);
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  gitEnv.GIT_CONFIG_GLOBAL = path.join(root, 'absent-git-config');
  gitEnv.GIT_CONFIG_NOSYSTEM = '1';
  gitEnv.GIT_CEILING_DIRECTORIES = root;
  const env = { ...gitEnv, LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: runs, CODEX_HOME: codexHome };
  return { root, repo, codexHome, runs, env };
}

function runGit(tree, ...args) {
  const result = git(tree.repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'commit.gpgsign=false', ...args], tree.env);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout.trim();
}

function commit(tree, message) {
  runGit(tree, 'commit', '--quiet', '--allow-empty', '-m', message);
  return runGit(tree, 'rev-parse', 'HEAD');
}

function initRepository(tree) {
  runGit(tree, 'init', '--quiet', '--initial-branch=main');
  const first = commit(tree, 'initial root');
  commit(tree, 'tip');
  return first;
}

function addOrphanRoot(tree) {
  runGit(tree, 'checkout', '--quiet', '--orphan', 'unrelated');
  return commit(tree, 'unrelated root');
}

function order(tree, { repository = tree.repo, grant } = {}) {
  return orderInvocation({
    agent: 'codex-scout', dir: tree.root, task: 'Inspect the fixture.',
    questions: grant?.kind === 'resume' ? undefined : ['What is in this fixture?'],
    order: { repository, slug: 'repository-identity', 'order id': 'repository-identity',
      ...(grant?.kind === 'resume' ? { resume: `${grant.run} \u2014 ${grant.reason}` } : {}) },
    grant: grant?.kind === 'retry' ? grant : undefined,
  }).argv;
}

function launch(tree, args, { worker = 'spawn', failPublication = null, forbidGit = false } = {}) {
  return mockedLauncher(`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { firstStdoutReceiptDir } from ${JSON.stringify(RECEIPTS_MODULE)};
import { isRunId, RUN_ID_FILE } from ${JSON.stringify(RUN_ID_MODULE)};
${launcherProcessMocks({ worker, probe: 'marker', workerPid: 'parent' })}
const identity = ${JSON.stringify(IDENTITY)};
const failedFile = ${JSON.stringify(failPublication)};
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function assertRunId(dir) {
  const record = readJson(path.join(dir, RUN_ID_FILE));
  assert.equal(record.version, 1);
  assert.ok(isRunId(record.runId), 'run ID must be a valid UUIDv4');
}

// D18 publishes startup status, then run ID, then repository identity.
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  const file = path.basename(to);
  const dir = path.dirname(to);
  if (file === RUN_ID_FILE) {
    const status = readJson(path.join(dir, 'status.json'));
    assert.equal(status.state, 'running');
    assert.equal(status.repository_identity_expected, true);
  }
  if (file === identity) assertRunId(dir);
  if (file === failedFile) throw new Error('injected publication failure for ' + file);
  return rename(from, to);
};

const log = console.log;
console.log = (line, ...rest) => {
  if (typeof line === 'string' && line.startsWith('RUN=')) {
    const dir = firstStdoutReceiptDir(line);
    assertRunId(dir);
    assert.ok(fs.existsSync(path.join(dir, identity)), 'identity must exist at RUN announcement');
  }
  log(line, ...rest);
};

const writeFile = fs.writeFileSync;
fs.writeFileSync = (file, ...rest) => {
  if (typeof file === 'string' && path.basename(file) === 'worker.json') {
    const dir = path.dirname(file);
    assertRunId(dir);
    const published = readJson(path.join(dir, identity));
    assert.equal(published.version, 1);
  }
  return writeFile(file, ...rest);
};

if (${forbidGit}) {
  const spawnSync = childProcess.spawnSync;
  childProcess.spawnSync = (command, ...rest) => {
    assert.notEqual(command, 'git', 'a malformed header must refuse before Git work');
    return spawnSync(command, ...rest);
  };
}
`, args, tree.env, tree.root);
}

function registeredRun(output) {
  assert.equal(output.status, 0, output.stderr || output.stdout || output.error?.message);
  const line = output.stdout.split(/\r?\n/).find((part) => part.startsWith('RUN='));
  const dir = firstStdoutReceiptDir(line);
  assert.ok(dir, output.stdout);
  const { runId } = readJson(path.join(dir, RUN_ID_FILE));
  assert.equal(line, `RUN=${dir} order-id=repository-identity run-id=${runId}`, output.stdout);
  assert.equal(receiptRunId(line), runId);
  assert.ok(isMarkedRunDirName(path.basename(dir)), dir);
  assert.equal(readJson(path.join(dir, 'status.json')).repository_identity_expected, true);
  assert.ok(fs.existsSync(path.join(dir, 'worker.json')));
  return dir;
}

function expectedIdentity(tree, roots) {
  return { version: 1, gitCommonDir: fs.realpathSync(path.join(tree.repo, '.git')),
    rootCommits: [...roots].sort(), reason: null };
}

function finishFailedRun(tree, dir) {
  const statusPath = path.join(dir, 'status.json');
  const status = readJson(statusPath);
  const stoppedAt = new Date().toISOString();
  const thread = '01234567-89ab-4cde-8f01-23456789abcd';
  fs.writeFileSync(statusPath, JSON.stringify({ ...status, state: 'finished', pid: null, finished_at: stoppedAt }), 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    agent: status.agent, phase: status.phase, status: 'FAIL', result_ok: false, session_id: thread,
    situation: { kind: 'silent-stall-candidate' },
    stop: { trigger: 'deadline', tree_stop: { state: 'stopped' },
      session: { state: 'observed', last_record_at: stoppedAt } },
  }), 'utf8');
  fs.writeFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'thread.started', thread_id: thread })}\n`, 'utf8');
  const day = new Date(status.started_at);
  const sessionDir = path.join(tree.codexHome, 'sessions', String(day.getFullYear()),
    String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
  fs.mkdirSync(sessionDir, { recursive: true });
  const timestamp = status.started_at.slice(0, 19).replaceAll(':', '-');
  fs.writeFileSync(path.join(sessionDir, `rollout-${timestamp}-${thread}.jsonl`), `${JSON.stringify({
    timestamp: stoppedAt, ordinal: 1, type: 'session_meta', payload: { id: thread },
  })}\n`, 'utf8');
}

test('a fresh launch publishes its run ID and repository identity before announcing and handing off', () => {
  const tree = fixture();
  const root = initRepository(tree);
  const dir = registeredRun(launch(tree, order(tree)));
  assert.deepEqual(readJson(path.join(dir, IDENTITY)), expectedIdentity(tree, [root]));
});

test('a launch outside Git still registers and publishes its reason', () => {
  const tree = fixture();
  const dir = registeredRun(launch(tree, order(tree)));
  assert.deepEqual(readJson(path.join(dir, IDENTITY)), {
    version: 1, gitCommonDir: null, rootCommits: null, reason: 'not_a_repository',
  });
});

test('a malformed repository header refuses before Git work or run registration', () => {
  const tree = fixture();
  const output = launch(tree, order(tree, { repository: 'relative/path' }), { worker: 'forbidden', forbidGit: true });
  assert.equal(output.status, 2, output.stderr);
  assert.match(output.stderr, /`repository:` must be an absolute path/);
  assert.doesNotMatch(output.stdout, /^RUN=/m);
  assert.equal(fs.existsSync(tree.runs), false);
});

for (const [file, expectedFiles] of [[IDENTITY, [RUN_ID_FILE, 'status.json']], [RUN_ID_FILE, ['status.json']]]) {
  test(`a ${file} publication failure stops before the announcement and worker handoff`, () => {
    const tree = fixture();
    const output = launch(tree, order(tree), { worker: 'forbidden', failPublication: file });
    assert.equal(output.status, 1, output.stderr);
    assert.ok(output.stderr.includes(`injected publication failure for ${file}`), output.stderr);
    assert.doesNotMatch(output.stdout, /^RUN=/m);
    const files = fs.readdirSync(tree.runs, { recursive: true });
    const statuses = files.filter((entry) => path.basename(entry) === 'status.json');
    assert.equal(statuses.length, 1);
    const statusPath = path.join(tree.runs, statuses[0]);
    const status = readJson(statusPath);
    assert.equal(status.repository_identity_expected, true);
    assert.equal(status.state, 'running');
    assert.deepEqual(fs.readdirSync(path.dirname(statusPath)).sort(), expectedFiles);
  });
}

test('attaching to a live order preserves the original run ID and identity after an unrelated root appears', () => {
  const tree = fixture();
  const root = initRepository(tree);
  const args = order(tree);
  const dir = registeredRun(launch(tree, args));
  const original = readIdentity(dir);
  const originalRunId = fs.readFileSync(path.join(dir, RUN_ID_FILE));
  assert.deepEqual(readJson(path.join(dir, IDENTITY)), expectedIdentity(tree, [root]));
  const unrelated = addOrphanRoot(tree);
  assert.notEqual(unrelated, root);

  const output = launch(tree, [...args, '--no-wait'], { worker: 'forbidden' });
  assert.equal(output.status, 4, output.stderr || output.stdout);
  assert.ok(output.stdout.startsWith(`ATTACH=${dir} order-id=repository-identity started=`), output.stdout);
  assert.equal(receiptRunId(output.stdout.split(/\r?\n/, 1)[0]), JSON.parse(originalRunId.toString('utf8')).runId);
  assert.doesNotMatch(output.stdout, /^RUN=/m);
  assert.deepEqual(readIdentity(dir), original);
  assert.deepEqual(fs.readFileSync(path.join(dir, RUN_ID_FILE)), originalRunId);
});

for (const [kind, field] of [['retry', 'retry_of'], ['resume', 'resumed_from']]) {
  test(`a manual ${kind} registers a new run ID and publishes the current repository identity`, () => {
    const tree = fixture();
    const first = initRepository(tree);
    const parent = registeredRun(launch(tree, order(tree)));
    const parentRunId = readJson(path.join(parent, RUN_ID_FILE)).runId;
    const original = readIdentity(parent);
    assert.deepEqual(readJson(path.join(parent, IDENTITY)), expectedIdentity(tree, [first]));
    finishFailedRun(tree, parent);
    const second = addOrphanRoot(tree);

    const run = path.basename(parent);
    const dir = registeredRun(launch(tree, order(tree, { grant: { kind, run, reason: 'finish the failed attempt' } })));
    assert.notEqual(dir, parent);
    assert.notEqual(readJson(path.join(dir, RUN_ID_FILE)).runId, parentRunId);
    assert.equal(readJson(path.join(dir, 'status.json'))[field], run);
    assert.deepEqual(readJson(path.join(dir, IDENTITY)), expectedIdentity(tree, [first, second]));
    assert.deepEqual(readIdentity(parent), original);
  });
}
