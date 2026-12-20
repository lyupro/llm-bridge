import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { readTaskDocument, RunnerUsageError, withActionRow } from '../../src/home/lib/runner/args.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { gitArgs, gitExecutable } from '../../src/home/lib/runner/git-exec.mjs';
import { resolveRunPhase, runPhaseDecision } from '../../src/home/lib/runner/preflight.mjs';
import * as runEnv from '../../src/home/lib/runner/run-env.mjs';
import { settleTaskDocument, settleTaskInput } from '../../src/home/lib/runner/task-input.mjs';

const taskFile = fileURLToPath(import.meta.url);
const checkout = path.resolve(path.dirname(taskFile), '../..').replaceAll('\\', '/');
const order = 'order id: plan-85-scout-20261204';
const repository = `repository: ${checkout}`;
const body = 'Inspect the preflight boundary.';

function mockBuiltin(t, object, name, implementation) {
  const mocked = t.mock.method(object, name, implementation);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  return mocked;
}

function mockTaskFile(t, input) {
  // Use an existing path for repository discovery and serve the order bytes in memory.
  const readFileSync = fs.readFileSync;
  mockBuiltin(t, fs, 'readFileSync', (file, ...args) => {
    if (file === 0) return Buffer.alloc(0);
    if (file === taskFile) return Buffer.from(input, 'utf8');
    return readFileSync(file, ...args);
  });
}

function mockGit(t, result = () => ({ status: 0, stdout: `${checkout}\n`, stderr: '' })) {
  mockBuiltin(t, childProcess, 'spawnSync', (command, args) => {
    // Plan_85 D25: discovery runs git by its absolute path, behind the shared policy flags.
    assert.equal(command, gitExecutable());
    const policy = gitArgs('', []).slice(0, -2);
    const at = policy.length;
    assert.deepEqual([...args.slice(0, at + 1), ...args.slice(at + 2)], [...policy, '-C', 'rev-parse', '--show-toplevel']);
    return result(args[at + 1]);
  });
}

function assertDieParity(refusal, invoke, stderr) {
  assert.ok(refusal);
  assert.doesNotMatch(refusal.text, /^Action: /m);
  const message = withActionRow(refusal.text, refusal.action);
  assert.throws(invoke, { constructor: RunnerUsageError, message, exitCode: refusal.exit });
  assert.deepEqual(stderr.mock.calls.map(({ arguments: args }) => args), [[`run-codex: ${message}`]]);
}

const taskRefusals = [
  {
    name: 'header problem precedes repository validation',
    headers: ['repository: relative-repo'],
    expected: /missing required header label "order id:"/,
  },
  {
    name: 'normalized option problem precedes repository validation',
    agent: 'codex-advisor',
    headers: [order, 'phase: scope', 'decisions: ../ledger.md', 'repository: relative-repo'],
    expected: /decisions:.*without parent segments/,
  },
  {
    name: 'invalid repository label',
    headers: [order, 'repository: relative-repo'],
    expected: /repository:.*must be an absolute path/,
  },
  {
    name: 'repository label becomes invalid during resolution',
    headers: [order, repository],
    expected: /repository:.*must name an existing directory/,
    repositoryDisappears: true,
  },
  {
    name: 'required repository label',
    headers: [order],
    expected: /requires a repository label/,
    git: () => ({ status: 128, stdout: '', stderr: 'fatal: not a git repository' }),
  },
  {
    name: 'repository discovery failure',
    headers: [order, repository],
    expected: /repository discovery failed/,
    git: () => ({
      status: null, stdout: '', stderr: '', error: new Error('test Git discovery failure'),
    }),
  },
  {
    name: 'repository mismatch',
    headers: [order, `${repository}/src`],
    expected: /task file worktree.*does not match repository label/,
    git: (directory) => {
      const root = directory === `${checkout}/src` ? directory : checkout;
      return { status: 0, stdout: `${root}\n`, stderr: '' };
    },
  },
  {
    name: 'dubious repository ownership',
    headers: [order, repository],
    expected: /Git refused the repository as dubious ownership/,
    git: () => ({
      status: 128, stdout: '', stderr: `fatal: detected dubious ownership in repository at '${checkout}'\n`,
    }),
    action: 'git-dubious-ownership',
    exit: EXIT.FAIL,
  },
  {
    name: 'an unknown review changeset',
    agent: 'codex-review',
    headers: [order, repository, 'changeset: bas:main'],
    expected: /changeset:.*must be uncommitted, base:<name> or commit:<id>.*"bas:main"/,
  },
  {
    name: 'decisions ledger is missing',
    agent: 'codex-advisor',
    headers: [order, repository, 'phase: scope', 'decisions: tests/runner/missing-parity-ledger.md'],
    expected: /decisions:.*must name an existing regular readable file/,
  },
  {
    name: 'scout without questions',
    headers: [order, repository, 'continue: prior-run — continue inspecting the boundary'],
    expected: /a sub-question is required for codex-scout/,
  },
  {
    name: 'unrecognized question kind',
    headers: [order, repository, 'continue: prior-run — continue inspecting the boundary'],
    task: `${body}\n\n## Questions\n\n1. [unrecognized] How is preflight called?`,
    expected: /Q1 has an invalid question-kind marker/,
  },
  {
    name: 'noWait with a grant',
    headers: [order, repository, 'resume: prior-run — continue inspecting the boundary'],
    expected: /--no-wait cannot be combined with a `resume:` grant/,
  },
];

for (const fixture of taskRefusals) {
  test(`settleTaskDocument refuses ${fixture.name} with launcher parity`, (t) => {
    const opts = {
      agent: fixture.agent ?? 'codex-scout',
      'task-file': taskFile,
      noWait: true,
      continue: false,
      questions: ['Stale question'],
      verify: 'stale command',
    };
    const original = structuredClone(opts);
    mockTaskFile(t, `${fixture.headers.join('\n')}\n\n${fixture.task ?? body}\n`);
    mockGit(t, fixture.git);
    let checks = 0;
    if (fixture.repositoryDisappears) {
      const statSync = fs.statSync;
      mockBuiltin(t, fs, 'statSync', (file, ...args) => {
        if (file === checkout && ++checks > 1) return { isDirectory: () => false };
        return statSync(file, ...args);
      });
    }
    const stderr = t.mock.method(console, 'error', () => {});
    const document = readTaskDocument(opts);
    const decision = settleTaskDocument({ opts, document });
    assert.deepEqual(opts, original);
    assert.equal(stderr.mock.callCount(), 0);
    assert.deepEqual(decision, {
      refusal: { text: decision.refusal?.text, action: fixture.action ?? 'usage', exit: fixture.exit ?? EXIT.USAGE },
    });
    assert.match(decision.refusal.text, fixture.expected);
    checks = 0;
    assertDieParity(decision.refusal, () => settleTaskInput(opts), stderr);
  });
}

test('settleTaskDocument returns all settled options and leaves applying them to the launcher', (t) => {
  const question = '[context-only] How is preflight called?';
  const bareQuestion = 'How is a refusal returned?';
  mockTaskFile(t, [
    order, repository, '', body, '', '## Questions', '',
    `1. ${question}`, `2. ${bareQuestion}`, '', '## Verify', '', 'node --version', '',
  ].join('\n'));
  mockGit(t);
  const opts = { agent: 'codex-scout', 'task-file': taskFile, noWait: true, continue: true };
  const original = { ...opts };
  const document = readTaskDocument(opts);
  const decision = settleTaskDocument({ opts, document });
  assert.deepEqual(opts, original);
  assert.deepEqual(decision, {
    task: body,
    header: document.header,
    taskBody: document.taskBody,
    settled: {
      orderId: 'plan-85-scout-20261204',
      decisions: null,
      slug: 'plan-85-scout-20261204',
      changeset: 'uncommitted',
      scopeNewPatterns: [],
      scopePatterns: [],
      repo: fs.realpathSync(checkout),
      continue: false,
      questions: [question, bareQuestion],
      verify: 'node --version',
    },
  });
  assert.deepEqual(settleTaskInput(opts), {
    task: decision.task, header: decision.header, taskBody: decision.taskBody,
  });
  assert.deepEqual(opts, { ...original, ...decision.settled });
});

const budgets = { advisor: { scope: 10, advise: 35 }, scout: { default: 15 } };

for (const [name, phase, action] of [
  ['advise without continuation', 'advise', 'grant-decision'],
  ['undeclared phase', 'unknown', 'usage'],
  ['missing phase', undefined, 'usage'],
]) {
  test(`runPhaseDecision refuses ${name} with launcher parity`, (t) => {
    const stderr = t.mock.method(console, 'error', () => {});
    const input = { agent: 'codex-advisor', phase, continue: false };
    // The continuation refusal must win before phase lookup, even with no advisor budget.
    const availableBudgets = phase === 'advise' ? {} : budgets;
    const { refusal } = runPhaseDecision(input, availableBudgets);
    assert.equal(stderr.mock.callCount(), 0);
    assert.equal(refusal.action, action);
    assert.equal(refusal.exit, EXIT.USAGE);
    assertDieParity(refusal, () => resolveRunPhase(input, availableBudgets), stderr);
  });
}

test('runPhaseDecision resolves declared and default phases with launcher parity', () => {
  for (const [input, phase] of [
    [{ agent: 'codex-advisor', phase: 'advise', continue: true }, 'advise'],
    [{ agent: 'codex-scout', phase: undefined, continue: false }, 'default'],
  ]) {
    assert.deepEqual(runPhaseDecision(input, budgets), { phase });
    assert.equal(resolveRunPhase(input, budgets), phase);
  }
});

function mockRunConfig(t, contents) {
  const readFileSync = fs.readFileSync;
  return mockBuiltin(t, fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && path.basename(file) === 'config.json') return contents;
    return readFileSync(file, ...args);
  });
}

function loadedRunEnv() {
  return { runEnv: runEnv.RUN_ENV, cleanEnv: runEnv.CLEAN_ENV, recoveryBrake: runEnv.RECOVERY_BRAKE };
}

test('readRunEnvDecision returns the environment without assigning the live bindings', (t) => {
  mockRunConfig(t, '{"hooks":false,"plugins":false}');
  const before = loadedRunEnv();
  const decision = runEnv.readRunEnvDecision();
  assert.equal(decision.runEnv.hooks, false);
  assert.equal(decision.runEnv.plugins, false);
  assert.deepEqual(decision.cleanEnv, ['--disable', 'hooks', '--disable', 'plugins']);
  assert.ok(decision.recoveryBrake);
  assert.deepEqual(loadedRunEnv(), before);
  runEnv.loadRunEnv();
  assert.deepEqual(loadedRunEnv(), decision);
});

test('readRunEnvDecision returns a broken config refusal with loader parity', (t) => {
  mockRunConfig(t, '{');
  const stdout = t.mock.method(console, 'log', () => {});
  const stderr = t.mock.method(console, 'error', () => {});
  const exit = t.mock.method(process, 'exit', () => {});
  const before = loadedRunEnv();
  const { refusal } = runEnv.readRunEnvDecision();
  assert.match(refusal.text, /^FAIL — .*cannot be parsed as JSON.*\nRun was not started; quota was not spent$/);
  assert.doesNotMatch(refusal.text, /^Action: /m);
  assert.equal(refusal.action, 'runner-fault');
  assert.equal(refusal.exit, EXIT.FAIL);
  assert.deepEqual(loadedRunEnv(), before);
  assert.equal(stdout.mock.callCount(), 0);
  assert.equal(exit.mock.callCount(), 0);
  runEnv.loadRunEnv();
  assert.deepEqual(stdout.mock.calls.map(({ arguments: args }) => args), [[withActionRow(refusal.text, refusal.action)]]);
  assert.deepEqual(exit.mock.calls.map(({ arguments: args }) => args), [[refusal.exit]]);
  assert.equal(stderr.mock.callCount(), 0);
  assert.deepEqual(loadedRunEnv(), before);
});
