/** Guards OW-144 D1 at launch, where recovery and build baseline snapshots have different lifetimes. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { decodeSnapshot, encodeSnapshot } from '../../src/home/lib/meta/snapshot-format.mjs';
import { firstStdoutReceiptDir } from '../../src/home/lib/run-receipts.mjs';
import { untrackedState } from '../../src/home/lib/runner/git-state.mjs';
import { resolveProjectRunsDir } from '../../src/home/lib/runner/project-dir.mjs';
import { DEAD_PID } from '../meta/test-fixtures.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';
import { mockedLauncher } from './pre-start-fixtures.mjs';

const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), data, 'utf8');
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const ordinaryFile = 'ordinary.txt';
const ignoredFile = 'ignored.txt';

function fixture({ git = true } = {}) {
  const root = makeTempTree('launcher-lazy-snapshot-');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codex-home');
  const runs = path.join(root, 'runs');
  for (const dir of [repo, home, codexHome]) fs.mkdirSync(dir);
  if (git) {
    const initialized = spawnSync('git', ['-C', repo, 'init', '--quiet'], { encoding: 'utf8', windowsHide: true });
    assert.equal(initialized.status, 0, initialized.error?.message ?? initialized.stderr);
  }
  write(home, 'config.json', '{"settlementMarking":false}');
  return {
    root, repo, project: resolveProjectRunsDir(runs, repo).dir,
    env: { LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: runs, CODEX_HOME: codexHome, GIT_CEILING_DIRECTORIES: root },
  };
}

function priorRun({ project, repo }, name, state, baseline) {
  const dir = path.join(project, name);
  fs.mkdirSync(dir);
  write(dir, 'status.json', JSON.stringify({ state, repo, pid: DEAD_PID, agent: 'codex-build' }));
  write(dir, 'state-before.txt', baseline);
  if (state === 'finished') write(dir, 'meta.json', '{"status":"OK"}');
  return dir;
}

function launch({ root, repo, env }, { build = false, beforeAdmission = '' } = {}) {
  const { argv } = orderInvocation({
    agent: build ? 'codex-build' : 'codex-scout', dir: root,
    order: { repository: repo, 'order id': 'OW-144-fixture', slug: 'lazy-snapshot',
      ...(build ? { scope: `${ordinaryFile}, ${ignoredFile}` } : {}) },
    advice: build ? 'mechanical' : undefined,
    task: build ? 'Make the requested mechanical edit.' : undefined,
    questions: build ? undefined : ['What is in this fixture?'],
  });
  const output = mockedLauncher(`
import assert from 'node:assert/strict';
import fs from 'node:fs';
${launcherProcessMocks({ worker: 'spawn', probe: 'marker' })}
const spawnSync = childProcess.spawnSync;
const commands = [];
let branchChecked = false;
childProcess.spawnSync = (command, args, options) => {
  if (launcherMocksIsGit(command)) {
    commands.push(args);
    // OW-144 D1 lets this mutation land after the sweep and before fresh build admission.
    if (!branchChecked && args.includes('symbolic-ref')) {
      branchChecked = true;
      ${beforeAdmission}
    }
  }
  return spawnSync(command, args, options);
};
process.on('exit', () => console.log('GIT=' + JSON.stringify(commands)));
`, argv, env, repo);
  assert.equal(output.status, 0, output.stderr || output.stdout || output.error?.message);
  const runDir = firstStdoutReceiptDir(output.stdout);
  assert.ok(runDir, output.stdout);
  const commands = JSON.parse(output.stdout.split(/\r?\n/).find((row) => row.startsWith('GIT=')).slice(4));
  return { runDir, commands };
}

for (const count of [0, 12]) {
  test(`scout with ${count} finished runs starts no snapshot Git process`, () => {
    const tree = fixture();
    for (let index = 0; index < count; index += 1) priorRun(tree, `finished-${index}`, 'finished', '');
    const { commands } = launch(tree);
    assert.ok(commands.some((args) => args.includes('rev-parse') && args.includes('--show-toplevel')));
    assert.deepEqual(commands.filter((args) => args.includes('--numstat') || args.includes('ls-files')), []);
  });
}

test('a non-Git launch closes an abandoned run without a snapshot', () => {
  const tree = fixture({ git: false });
  const dead = priorRun(tree, 'dead', 'running', '');
  const { commands } = launch(tree);
  const status = JSON.parse(read(dead, 'status.json'));
  assert.equal(status.state, 'abandoned');
  assert.match(status.abandoned_reason, /no current worktree snapshot was supplied, so no file list is available\./);
  assert.deepEqual(commands.filter((args) => args.includes('--numstat') || args.includes('ls-files')), []);
});

test('the fresh build baseline includes ordinary and scoped ignored edits after the sweep', () => {
  const tree = fixture();
  write(tree.repo, '.gitignore', `${ignoredFile}\n`);
  write(tree.repo, ordinaryFile, 'old ordinary content');
  write(tree.repo, ignoredFile, 'old ignored content');
  const state = (file) => untrackedState(path.join(tree.repo, file), { repoRoot: tree.repo });
  const oldOrdinary = state(ordinaryFile);
  const oldIgnored = state(ignoredFile);
  const dead = priorRun(tree, 'dead', 'running', encodeSnapshot([
    { path: '.gitignore', state: state('.gitignore') },
    { path: ordinaryFile, state: oldOrdinary }, { path: ignoredFile, state: oldIgnored },
  ]));
  write(dead, 'scope-ignored.txt', `${ignoredFile}\n`);

  const { runDir, commands } = launch(tree, { build: true, beforeAdmission: `
assert.equal(JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dead, 'status.json'))}, 'utf8')).state, 'abandoned');
fs.writeFileSync(${JSON.stringify(path.join(tree.repo, ordinaryFile))}, 'new ordinary content', 'utf8');
fs.writeFileSync(${JSON.stringify(path.join(tree.repo, ignoredFile))}, 'new ignored content', 'utf8');
` });
  const recovery = JSON.parse(read(dead, 'meta.json'));
  assert.match(recovery.reason, /the current worktree has no files differing from state-before\.txt\./);
  assert.equal(read(runDir, 'scope-ignored.txt'), `${ignoredFile}\n`);
  const baseline = decodeSnapshot(read(runDir, 'state-before.txt'));
  assert.equal(baseline.ok, true);
  assert.equal(baseline.rows.get(ordinaryFile), state(ordinaryFile));
  assert.equal(baseline.rows.get(ignoredFile), state(ignoredFile));
  assert.notEqual(baseline.rows.get(ordinaryFile), oldOrdinary);
  assert.notEqual(baseline.rows.get(ignoredFile), oldIgnored);
  assert.equal(commands.filter((args) => args.includes('--numstat')).length, 2);
});
