/** Guards file-only task input before a run folder or paid process can exist. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { fileURLToPath } from 'node:url';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { makeHomeImage } from '../home-image.mjs';
import { orderInvocation, orderTaskText } from './order-invocation.mjs';
import { repositoryRefusal } from '../../src/home/lib/runner/order-repository.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUNNER = path.join(ROOT, 'src', 'home', 'lib', 'run-codex.mjs');
const BIN = path.join(ROOT, 'bin', 'llm-bridge.mjs');
const TASK_FILE_REQUIRED = '--task-file is required. Save the task to a file and pass its absolute path with --task-file.';

function fixture(t) {
  const root = makeTempTree('task-input-');
  t.after(() => removeTempTree(root));
  return root;
}

function args(taskFile) {
  // raw argv: task-input tests need literal paths, missing files, and absent --task-file.
  return ['--agent', 'codex-build', ...(taskFile ? ['--task-file', taskFile] : [])];
}

function taskText(repo, task) {
  return orderTaskText({
    order: { repository: repo, 'order id': 'task-input', scope: 'C:/absolute-is-refused' }, advice: 'test-only', task,
  });
}

function run(profile, entry, argv, root) {
  return spawnSync(process.execPath, isolatedNodeArgs(profile, [entry, ...argv]), {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LLM_BRIDGE_RUNS_ROOT: path.join(root, 'runs') },
  });
}

function runWithOpenStdin(profile, entry, argv, root, { input, extraEnv } = {}) {
  const child = spawn(process.execPath, isolatedNodeArgs(profile, [entry, ...argv]), {
    cwd: root,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, LLM_BRIDGE_RUNS_ROOT: path.join(root, 'runs'), ...extraEnv },
  });
  let stdout = '';
  let stderr = '';
  let error;
  let timedOut = false;
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.on('error', (err) => { error = err; });
  child.stdin.on('error', (err) => { error = err; });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 3000);
  return new Promise((resolve) => {
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr, error, timedOut, killed: child.killed });
    });
    // OW-146 D1: leave the writer open so any attempt to read stdin to EOF blocks.
    if (input !== undefined) child.stdin.write(input);
  });
}

function assertOpenStdinRefusal(result) {
  assert.ifError(result.error);
  assert.equal(result.timedOut, false, 'launcher timed out with stdin open');
  assert.equal(result.killed, false);
  assert.equal(result.signal, null);
  assert.equal(result.status, 2, result.stderr);
}

test('--task-file reads a non-empty task before later runner validation', (t) => {
  const root = fixture(t);
  const taskFile = path.join(root, 'task.md');
  fs.writeFileSync(taskFile, taskText(root, 'task from file'));
  // raw argv: this case tests reading the explicit --task-file channel.
  const result = run(makeAccountProfile(), RUNNER, args(taskFile), root);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /`scope:` pattern/);
  assert.doesNotMatch(result.stderr, /task file.*empty/);
});

test('missing and empty task files name the task-file channel', (t) => {
  const root = fixture(t);
  const profile = makeAccountProfile();
  const empty = path.join(root, 'empty.md');
  fs.writeFileSync(empty, ' \n');
  // raw argv: the task-file path deliberately does not exist.
  const missingResult = run(profile, RUNNER, args(path.join(root, 'missing.md')), root);
  assert.equal(missingResult.status, 2);
  assert.match(missingResult.stderr, /task file from --task-file could not be read/);
  // raw argv: the task file deliberately contains only whitespace.
  const emptyResult = run(profile, RUNNER, args(empty), root);
  assert.equal(emptyResult.status, 2);
  assert.match(emptyResult.stderr, /task file from --task-file is empty/);
});

test('--task-file refuses relative paths with the received value', (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'task.md'), 'wrong task from cwd\n');
  // raw argv: the task-file path must remain relative to test its refusal.
  const result = run(makeAccountProfile(), RUNNER, args('task.md'), root);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--task-file must be an absolute path; got "task\.md"/);
});

test('--task-file without a value has its own refusal', async (t) => {
  const root = fixture(t);
  // raw argv: pass the flag without its value to distinguish it from an absent flag.
  const result = await runWithOpenStdin(makeAccountProfile(), RUNNER, [...args(), '--task-file'], root);
  assertOpenStdinRefusal(result);
  assert.equal(result.stderr.split(/\r?\n/, 1)[0], 'run-codex: missing value for --task-file');
  assert.equal(fs.existsSync(path.join(root, 'runs')), false);
});

test('bytes on open stdin do not change the outcome of reading a task file', async (t) => {
  const root = fixture(t);
  const taskFile = path.join(root, 'task.md');
  fs.writeFileSync(taskFile, taskText(root, 'task from file'));
  const profile = makeAccountProfile();
  // raw argv: give the launcher the same file with idle and populated open pipes.
  const argv = args(taskFile);
  const [idle, populated] = await Promise.all([
    runWithOpenStdin(profile, RUNNER, argv, root),
    runWithOpenStdin(profile, RUNNER, argv, root, { input: taskText(root, 'ignored stdin bytes') }),
  ]);
  assertOpenStdinRefusal(idle);
  assertOpenStdinRefusal(populated);
  assert.match(idle.stderr, /`scope:` pattern/);
  assert.equal(populated.stdout, idle.stdout);
  assert.equal(populated.stderr, idle.stderr);
  assert.equal(fs.existsSync(path.join(root, 'runs')), false);
});

for (const missing of [false, true]) {
  test(`the direct runner and package command refuse ${missing ? 'a missing --task-file' : 'an empty task file'} with stdin open`, async (t) => {
    const root = fixture(t);
    const taskFile = path.join(root, 'empty.md');
    fs.writeFileSync(taskFile, '');
    // raw argv: both entry points must receive the same empty file or omit the flag.
    const argv = args(missing ? undefined : taskFile);
    const expected = missing ? TASK_FILE_REQUIRED : `task file from --task-file is empty: ${taskFile}`;
    const profile = makeAccountProfile();
    const home = await makeHomeImage(t);
    const [direct, command] = await Promise.all([
      runWithOpenStdin(profile, RUNNER, argv, root),
      runWithOpenStdin(profile, BIN, ['run', ...argv], root, { extraEnv: { LLM_BRIDGE_HOME: home } }),
    ]);
    assertOpenStdinRefusal(direct);
    assertOpenStdinRefusal(command);
    assert.equal(direct.stderr.split(/\r?\n/, 1)[0], `run-codex: ${expected}`);
    assert.equal(command.stdout, direct.stdout);
    assert.equal(command.stderr, direct.stderr);
    assert.equal(fs.existsSync(path.join(root, 'runs')), false);
  });
}

test('the direct file and package run command share the runner crash reply and exit code', async (t) => {
  const root = fixture(t);
  const runsRootFile = path.join(root, 'runs-root-file');
  fs.writeFileSync(runsRootFile, 'not a directory\n');
  const { argv } = orderInvocation({
    agent: 'codex-review', order: { repository: root, 'order id': 'crash-check' },
    task: 'force launcher crash', dir: root,
  });
  const env = { ...process.env, LLM_BRIDGE_RUNS_ROOT: runsRootFile };
  const profile = makeAccountProfile();
  const direct = spawnSync(process.execPath, isolatedNodeArgs(profile, [RUNNER, ...argv]), { cwd: root, encoding: 'utf8', windowsHide: true, env });
  // raw argv: the package entry point requires its run subcommand for crash parity.
  const command = spawnSync(process.execPath, isolatedNodeArgs(profile, [BIN, 'run', ...argv]), {
    cwd: root, encoding: 'utf8', windowsHide: true,
    env: { ...env, LLM_BRIDGE_HOME: await makeHomeImage(t) },
  });
  assert.equal(direct.status, 1);
  assert.equal(command.status, direct.status);
  assert.equal(command.stdout, direct.stdout);
  assert.match(command.stdout, /^FAIL — Codex runner crashed before creating the run folder:/);
  assert.equal(command.stderr, direct.stderr);
});

for (const question of ['[Context-Only] What were you handed?', '[web-reserch] What changed?',
  '[ web-research ] What changed?', 'What changed [web-research]?', '[web-research]']) {
  test(`a malformed scout marker refuses before any run folder or quota is spent: ${question}`, (t) => {
    const root = fixture(t);
    const { argv } = orderInvocation({
      agent: 'codex-scout', order: { repository: root, 'order id': 'bad-marker' },
      task: 'Scout the question.', questions: [question], dir: root,
    });
    const result = run(makeAccountProfile(), RUNNER, argv, root);
    assert.ifError(result.error);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Q1/);
    assert.match(result.stderr, /\[context-only\]/);
    assert.match(result.stderr, /\[web-research\]/);
    assert.match(result.stderr, /no quota was spent/);
    assert.equal(fs.existsSync(path.join(root, 'runs')), false);
  });
}

test('OW-061: repository must be an existing absolute directory kept verbatim by Windows', (t) => {
  const root = fixture(t);
  assert.equal(repositoryRefusal(root), null);
  assert.match(repositoryRefusal('tradeforge.loc (do not cd into codex-runs).'), /must be an absolute path/);
  assert.match(repositoryRefusal(path.join(root, 'Obsidian. Run the scope phase.')), /ending in a dot or a space/);
  assert.match(repositoryRefusal(path.join(root, 'trailing ')), /ending in a dot or a space/);
  assert.match(repositoryRefusal(path.join(root, 'missing')), /must name an existing directory/);
  fs.writeFileSync(path.join(root, 'file.txt'), 'x');
  assert.match(repositoryRefusal(path.join(root, 'file.txt')), /must name an existing directory/);
});

test('OW-061: a phrase in repository is refused for free before a runs folder exists', (t) => {
  const root = fixture(t);
  const taskFile = path.join(root, 'task.md');
  fs.writeFileSync(taskFile, taskText('Obsidian. Run the scope phase.', 'task from file'));
  // raw argv: this case tests the explicit --task-file channel with a malformed repository value.
  const result = run(makeAccountProfile(), RUNNER, args(taskFile), root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /`repository:` must be an absolute path/);
  assert.match(result.stderr, /quota was not spent/);
  assert.equal(fs.existsSync(path.join(root, 'runs')), false);
});


// OW-073: exercise the fresh-launch boundary without starting Codex or spending quota.
function settleFrom(profile, repo, agent, taskFile, input = '', setup = '') {
  const moduleUrl = new URL('../../src/home/lib/runner/task-input.mjs', import.meta.url).href;
  const script = `
    import fs from 'node:fs';
    import { settleTaskInput } from ${JSON.stringify(moduleUrl)};
    const opts = ${JSON.stringify({ agent, ...(taskFile ? { 'task-file': taskFile } : {}) })};
    const originalCwd = process.cwd();
    try {
      process.chdir(${JSON.stringify(repo)});
      ${setup}
      settleTaskInput(opts);
      console.log(JSON.stringify(opts));
    } catch (error) {
      process.exitCode = error.exitCode ?? 1;
    } finally {
      process.chdir(originalCwd);
    }
  `;
  return spawnSync(process.execPath, isolatedNodeArgs(profile, ['--input-type=module', '-e', script]), {
    encoding: 'utf8', windowsHide: true, input,
  });
}

function repositoryOrder(agent, repository) {
  return orderTaskText({
    order: {
      'order id': 'ow-073', ...(repository === undefined ? {} : { repository }),
      ...(agent === 'codex-build' ? { scope: 'shared.mjs' } : {}),
      ...(agent === 'codex-advisor' ? { phase: 'scope' } : {}),
    },
    ...(agent === 'codex-build' ? { advice: 'test-only' } : {}),
    ...(agent === 'codex-scout' ? { questions: ['Where is shared.mjs used?'] } : {}),
    task: agent === 'codex-advisor'
      ? 'Choose a scope.\n\n## Options\n- A: Keep the shared module.\n- B: Split the shared module.\n\n## Paths\n- shared.mjs'
      : 'Inspect shared.mjs.',
  });
}

for (const agent of ['codex-scout', 'codex-build', 'codex-review', 'codex-advisor']) {
  test(`OW-073: ${agent} uses the task worktree and refuses ambiguous repository sources`, (t) => {
    const root = fixture(t);
    const repos = ['A', 'B'].map((name) => path.join(root, name));
    for (const repo of repos) {
      fs.mkdirSync(repo);
      const init = spawnSync('git', ['init', repo], { encoding: 'utf8', windowsHide: true });
      assert.ifError(init.error);
      assert.equal(init.status, 0, init.stderr);
      fs.writeFileSync(path.join(repo, 'shared.mjs'), 'export const shared = true;\n');
    }
    const [repoA, repoB] = repos;
    const taskFile = path.join(repoA, 'task.md');
    const profile = makeAccountProfile();
    for (const label of [undefined, repoA]) {
      fs.writeFileSync(taskFile, repositoryOrder(agent, label));
      const accepted = settleFrom(profile, repoB, agent, taskFile);
      assert.ifError(accepted.error);
      assert.equal(accepted.status, 0, accepted.stderr);
      assert.equal(JSON.parse(accepted.stdout).repo, fs.realpathSync(repoA));
    }
    fs.writeFileSync(taskFile, repositoryOrder(agent, repoB));
    const mismatch = settleFrom(profile, repoB, agent, taskFile);
    assert.equal(mismatch.status, 2, mismatch.stderr);
    assert.ok(mismatch.stderr.includes(JSON.stringify(fs.realpathSync(repoA))), mismatch.stderr);
    assert.ok(mismatch.stderr.includes(JSON.stringify(fs.realpathSync(repoB))), mismatch.stderr);
    assert.match(mismatch.stderr, /fix the label or move the task file/);
    assert.match(mismatch.stderr, /The run folder was not created; quota was not spent\./);


    // OW-073: a label disappearing between validation and resolution keeps the path refusal.
    const disappeared = settleFrom(profile, repoB, agent, taskFile, '', `
      const stat = fs.statSync;
      let checks = 0;
      fs.statSync = (file, ...args) => file === ${JSON.stringify(repoB)} && ++checks > 1
        ? { isDirectory: () => false } : stat(file, ...args);
    `);
    assert.equal(disappeared.status, 2, disappeared.stderr);
    assert.match(disappeared.stderr, /must name an existing directory/);
    assert.doesNotMatch(disappeared.stderr, /fix the label or move the task file/);

    fs.writeFileSync(taskFile, repositoryOrder(agent));
    const discovery = settleFrom(profile, repoB, agent, taskFile, '', `
      fs.realpathSync = () => { throw new Error('OW-073 discovery unavailable'); };
    `);
    assert.equal(discovery.status, 2, discovery.stderr);
    assert.match(discovery.stderr, /repository discovery failed: "OW-073 discovery unavailable"/);
    assert.match(discovery.stderr, /The run folder was not created; quota was not spent\./);

    fs.writeFileSync(taskFile, repositoryOrder(agent, 'relative-repository'));
    const invalidLabel = settleFrom(profile, repoB, agent, taskFile, '', `
      fs.realpathSync = () => { throw new Error('discovery must not precede label validation'); };
    `);
    assert.equal(invalidLabel.status, 2, invalidLabel.stderr);
    assert.match(invalidLabel.stderr, /must be an absolute path to the repository/);
    assert.doesNotMatch(invalidLabel.stderr, /repository discovery failed/);

    const outsideTask = path.join(root, 'outside.md');
    fs.writeFileSync(outsideTask, repositoryOrder(agent));
    const outside = settleFrom(profile, repoB, agent, outsideTask);
    assert.equal(outside.status, 2, outside.stderr);
    assert.ok(outside.stderr.includes(JSON.stringify(outsideTask)), outside.stderr);
    assert.match(outside.stderr, /requires a repository label; add repository: <absolute path>/);
    assert.match(outside.stderr, /The run folder was not created; quota was not spent\./);

    const missingTaskFile = settleFrom(profile, repoB, agent, null, repositoryOrder(agent, repoB), `
      Object.defineProperty(process, 'stdin', {
        get() { throw new Error('task settlement must not access stdin'); },
      });
    `);
    assert.equal(missingTaskFile.status, 2, missingTaskFile.stderr);
    assert.equal(missingTaskFile.stderr.split(/\r?\n/, 1)[0], `run-codex: ${TASK_FILE_REQUIRED}`);

    fs.writeFileSync(outsideTask, repositoryOrder(agent, repoB));
    const labeled = settleFrom(profile, repoA, agent, outsideTask);
    assert.equal(labeled.status, 0, labeled.stderr);
    assert.equal(JSON.parse(labeled.stdout).repo, fs.realpathSync(repoB));
    assert.equal(fs.existsSync(path.join(root, 'runs')), false);
  });
}
