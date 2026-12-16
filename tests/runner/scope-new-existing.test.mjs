/** OW-102 D1: fresh admission checks disk, and same-order replay reads the original verdict. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { firstStdoutReceiptDir, receiptRunId } from '../../src/home/lib/run-receipts.mjs';
import { RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { validateNewScope } from '../../src/home/lib/runner/scope-check.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';

const LAUNCHER = new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url).href;
const MOVE_EXISTING = 'move the existing file to `scope:` and narrow the new-file pattern to exclude it';

function fixture() {
  const root = makeTempTree('scope-new-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'existing.mjs'), 'export default 1;\n', 'utf8');
  return { root, repo, runsRoot: path.join(root, 'runs'), profile: makeAccountProfile() };
}

function git(repo, ...args) {
  // raw argv: Git prepares and inspects only the isolated fixture repository.
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function buildOrder(repo, pattern, { orderId = 'ow102-build', grant, task = 'Write the declared file.' } = {}) {
  return orderInvocation({
    agent: 'codex-build',
    order: { repository: repo, scope: 'src/existing.mjs', 'scope new': pattern, 'order id': orderId },
    grant, advice: 'mechanical', task, dir: path.dirname(repo),
  }).argv;
}

function launch({ repo, runsRoot, profile }, argv, modes) {
  const script = `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    ${launcherProcessMocks(modes)}
    syncBuiltinESMExports();
    const { launcher } = await import(${JSON.stringify(LAUNCHER)});
    try {
      process.exitCode = await launcher(${JSON.stringify(argv)});
    } catch (error) {
      if (!error.exitCode) throw error;
      process.exitCode = error.exitCode;
    }
  `;
  // raw argv: use the real launcher and replace only its Codex process calls.
  const result = spawnSync(process.execPath, isolatedNodeArgs(profile, ['--input-type=module', '-e', script]), {
    cwd: repo, env: { ...process.env, LLM_BRIDGE_RUNS_ROOT: runsRoot },
    encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(result.error);
  return result;
}

test('a fresh order refuses an ignored literal before probing Codex or creating a run folder', () => {
  const tree = fixture();
  const pattern = 'LocalSettings.json';
  git(tree.repo, 'init');
  fs.writeFileSync(path.join(tree.repo, '.gitignore'), pattern + '\n', 'utf8');
  fs.writeFileSync(path.join(tree.repo, pattern), '{}\n', 'utf8');
  assert.equal(git(tree.repo, 'check-ignore', pattern), pattern);

  const result = launch(tree, buildOrder(tree.repo, pattern), { worker: 'forbidden', probe: 'forbidden' });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.ok(result.stderr.includes('`scope new:` pattern "LocalSettings.json" refused: ' +
    'matches existing path "LocalSettings.json". Fix: ' + MOVE_EXISTING + '.'));
  assert.match(result.stderr, /The run folder was not created; quota was not spent\./);
  assert.doesNotMatch(result.stdout, /^(?:RUN=|STARTED )/m);
  assert.deepEqual(fs.readdirSync(tree.runsRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name), ['repo']);
});

test('a glob covering new paths refuses when one ignored file already matches', () => {
  const { repo } = fixture();
  const existing = 'src/Local.json';
  git(repo, 'init');
  fs.writeFileSync(path.join(repo, '.gitignore'), existing + '\n', 'utf8');
  fs.writeFileSync(path.join(repo, existing), '{}\n', 'utf8');
  assert.equal(git(repo, 'check-ignore', existing), existing);

  const pattern = 'src/*.json';
  assert.deepEqual(validateNewScope(repo, [pattern]), {
    pattern, label: 'scope new', reason: 'matches existing path "src/Local.json"', action: MOVE_EXISTING,
  });
});

test('untracked and tracked files are refused, but an index entry alone is not a disk match', () => {
  const { root, repo } = fixture();
  const file = 'src/existing.mjs';
  git(repo, 'init');
  assert.equal(git(repo, 'ls-files', '--others', '--exclude-standard', '--', file), file);
  assert.equal(validateNewScope(repo, [file]).reason, 'matches existing path "src/existing.mjs"');

  git(repo, 'update-index', '--add', file);
  assert.equal(validateNewScope(repo, [file]).reason, 'matches existing path "src/existing.mjs"');

  fs.renameSync(path.join(repo, file), path.join(root, 'removed.mjs'));
  assert.equal(git(repo, 'ls-files', '--cached', file), file);
  assert.equal(validateNewScope(repo, [file, 'src/*.mjs']), null);
});

test('a glob matching a protected service file explains the restriction', () => {
  const { repo } = fixture();
  fs.mkdirSync(path.join(repo, '.codex', 'config'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.codex', 'config', 'local.json'), '{}\n', 'utf8');
  const pattern = '.c*/**/local.json';
  const refusal = validateNewScope(repo, [pattern]);
  assert.equal(refusal.pattern, pattern);
  assert.equal(refusal.label, 'scope new');
  assert.equal(refusal.reason, 'matches existing path ".codex/config/local.json"');
  assert.match(refusal.action, /narrow .*protected service directory/);
  assert.doesNotMatch(refusal.action, /`scope:`/);
  assert.equal(validateNewScope(repo, ['.c*/**/local.js?n']).reason, refusal.reason);
});

test('literals do not list directories and globs only descend through reachable prefixes', (t) => {
  const { repo } = fixture();
  fs.mkdirSync(path.join(repo, 'unrelated', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'deep'));
  const readdirSync = fs.readdirSync;
  const visits = [];
  t.mock.method(fs, 'readdirSync', (directory, options) => {
    visits.push(path.relative(repo, directory));
    return readdirSync(directory, options);
  });
  assert.equal(validateNewScope(repo, ['src/new.txt']), null);
  assert.deepEqual(visits, []);
  assert.equal(validateNewScope(repo, ['s?c/*.txt']), null);
  assert.deepEqual(visits, ['', 'src']);
  visits.length = 0;
  assert.equal(validateNewScope(repo, ['src/**/*.txt']), null);
  assert.deepEqual(visits, ['', 'src', path.join('src', 'deep')]);
});

function buildRunDir(stdout) {
  const line = stdout.split(/\r?\n/).find((part) => part.startsWith('RUN='));
  const runDir = firstStdoutReceiptDir(line);
  assert.ok(runDir, stdout);
  const { runId } = JSON.parse(fs.readFileSync(path.join(runDir, RUN_ID_FILE), 'utf8'));
  assert.equal(line, `RUN=${runDir} order-id=ow102-build run-id=${runId}`, stdout);
  assert.equal(receiptRunId(line), runId);
  return runDir;
}

test('a fresh order admits its absent file, and an identical replay returns the original verdict after creation', () => {
  const tree = fixture();
  const pattern = 'src/new-file.mjs';
  const argv = buildOrder(tree.repo, pattern);
  const started = launch(tree, argv, { worker: 'spawn', probe: 'marker' });
  assert.equal(started.status, 0, started.stdout + started.stderr);
  const runDir = buildRunDir(started.stdout);

  fs.writeFileSync(path.join(tree.repo, pattern), 'export default 2;\n', 'utf8');
  const reply = 'OK — the first build created src/new-file.mjs';
  fs.writeFileSync(path.join(runDir, 'meta.json'), JSON.stringify({ agent: 'codex-build', status: 'OK' }), 'utf8');
  fs.writeFileSync(path.join(runDir, 'reply.txt'), reply + '\n', 'utf8');

  const replay = launch(tree, argv, { worker: 'forbidden', probe: 'forbidden' });
  assert.equal(replay.status, 0, replay.stdout + replay.stderr);
  assert.equal(replay.stderr, '');
  assert.ok(replay.stdout.includes(`ATTACH=${runDir} order-id=ow102-build`), replay.stdout);
  const line = replay.stdout.split(/\r?\n/).find((part) => part.startsWith(`ATTACH=${runDir} order-id=ow102-build `));
  const { runId } = JSON.parse(fs.readFileSync(path.join(runDir, RUN_ID_FILE), 'utf8'));
  assert.equal(receiptRunId(line), runId);
  assert.ok(replay.stdout.includes(reply), replay.stdout);
  assert.doesNotMatch(replay.stdout, /^(?:RUN=|STARTED )/m);
  assert.deepEqual(fs.readdirSync(path.dirname(runDir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name), [path.basename(runDir)]);
});

function failedFirstPass(tree, pattern) {
  const started = launch(tree, buildOrder(tree.repo, pattern), { worker: 'spawn', probe: 'marker' });
  assert.equal(started.status, 0, started.stdout + started.stderr);
  const runDir = buildRunDir(started.stdout);

  fs.writeFileSync(path.join(tree.repo, pattern), 'export default 2;\n', 'utf8');
  const statusFile = path.join(runDir, 'status.json');
  const status = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  fs.writeFileSync(statusFile, JSON.stringify({ ...status, state: 'finished' }), 'utf8');
  const reason = 'run stopped on its deadline after creating the declared file';
  fs.writeFileSync(path.join(runDir, 'meta.json'), JSON.stringify({ agent: 'codex-build', status: 'FAIL', reason }), 'utf8');
  fs.writeFileSync(path.join(runDir, 'reply.txt'), `FAIL — ${reason}\n`, 'utf8');
  return runDir;
}

for (const [kind, link] of [['continue', 'continued_from'], ['retry', 'retry_of']]) {
  test(`a ${kind}: pass starts after the first pass creates the declared new file`, () => {
    const tree = fixture();
    const pattern = 'src/new-file.mjs';
    const firstRun = failedFirstPass(tree, pattern);
    const grant = { kind, run: path.basename(firstRun), reason: 'finish the work after the deadline' };

    const result = launch(tree, buildOrder(tree.repo, pattern, { grant }), { worker: 'spawn', probe: 'marker' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const runDir = buildRunDir(result.stdout);
    assert.notEqual(runDir, firstRun);
    const status = JSON.parse(fs.readFileSync(path.join(runDir, 'status.json'), 'utf8'));
    assert.equal(status[link], grant.run);
  });
}

test('a fresh order refuses a new file created by an earlier order', () => {
  const tree = fixture();
  const pattern = 'src/new-file.mjs';
  const firstRun = failedFirstPass(tree, pattern);
  const argv = buildOrder(tree.repo, pattern, { orderId: 'ow102-fresh', task: 'Generate the new module.' });

  const result = launch(tree, argv, { worker: 'forbidden', probe: 'forbidden' });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.ok(result.stderr.includes(`\`scope new:\` pattern "${pattern}" refused: matches existing path "${pattern}"`));
  assert.match(result.stderr, /The run folder was not created; quota was not spent\./);
  assert.doesNotMatch(result.stdout, /^(?:RUN=|STARTED )/m);
  assert.deepEqual(fs.readdirSync(path.dirname(firstRun), { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name), [path.basename(firstRun)]);
});
