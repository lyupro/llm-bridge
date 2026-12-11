/** Plan_85 D50: only the review order carries the frozen upstream. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mock, test } from 'node:test';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { READ_PROMPT_PROTOCOL } from '../../src/home/lib/runner/git-read-prompt.mjs';
import { reserveRecoveryChild } from '../../src/home/lib/runner/recovery-launch.mjs';
import { workerOrder } from '../../src/home/lib/runner/worker-order.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';

const LAUNCHER = new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url).href;
const TASK_INPUT = new URL('../../src/home/lib/runner/task-input.mjs', import.meta.url).href;
const UPSTREAM = 'https://review.example.test/backend';
const THREAD = '12345678-1234-1234-1234-123456789abc';
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const json = (dir, name) => JSON.parse(read(dir, name));
const put = (dir, name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value), 'utf8');

function fixture() {
  const root = makeTempTree('review-upstream-');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codex-home');
  for (const dir of [repo, home, codexHome]) fs.mkdirSync(dir);
  const init = spawnSync('git', ['init', '--quiet'], { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(init.status, 0, init.stderr || init.error?.message);
  fs.writeFileSync(path.join(repo, 'source.mjs'), 'export default 1;\n', 'utf8');
  return { root, repo, home, codexHome, runs: path.join(root, 'runs') };
}

function launch(tree, { agent = 'codex-review', grant, refuse = false } = {}) {
  const { argv } = orderInvocation({
    agent, order: { repository: tree.repo, 'order id': 'review-upstream' },
    grant: grant ? { ...grant, kind: 'continue' } : undefined,
    questions: agent === 'codex-scout' ? ['What does source.mjs export?'] : undefined,
    task: grant ? 'Finish the stopped review.' : 'Inspect source.mjs.',
    dir: tree.root,
  });
  // The resume label is not public yet. Supply the parsed grant to the real launcher.
  const taskInput = `
    import { settleTaskInput as original } from ${JSON.stringify(TASK_INPUT)};
    export function settleTaskInput(opts) {
      const result = original(opts);
      result.header.grant = ${JSON.stringify(grant)};
      return result;
    }`;
  const source = `
    import childProcess from 'node:child_process';
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    ${launcherProcessMocks({ worker: refuse ? 'forbidden' : 'spawn', probe: refuse ? 'forbidden' : 'marker' })}
    if (${refuse}) {
      const rejectCodex = (spawn) => (command, args, options) => {
        if (!launcherMocksIsGit(command)) throw new Error('Review refusal started a process');
        return spawn(command, args, options);
      };
      childProcess.spawn = rejectCodex(childProcess.spawn);
      childProcess.spawnSync = rejectCodex(childProcess.spawnSync);
    }
    syncBuiltinESMExports();
    if (${Boolean(grant)}) registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === './task-input.mjs' && context.parentURL === ${JSON.stringify(LAUNCHER)}) {
          return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(taskInput)}), shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
    });
    const { launcher } = await import(${JSON.stringify(LAUNCHER)});
    process.exitCode = await launcher(${JSON.stringify(argv)});
  `;
  const output = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: tree.repo, input: '', encoding: 'utf8', timeout: 10_000, windowsHide: true,
    env: { ...process.env, LLM_BRIDGE_HOME: tree.home, LLM_BRIDGE_RUNS_ROOT: tree.runs, CODEX_HOME: tree.codexHome },
  });
  assert.equal(output.status, refuse ? 1 : 0, output.stderr || output.stdout || output.error?.message);
  if (refuse) {
    assert.equal(output.stderr, '');
    const rows = output.stdout.trimEnd().split(/\r?\n/);
    assert.equal(rows.length, 3);
    assert.match(rows[0], /^FAIL — /);
    assert.ok(rows[0].includes(path.join(tree.home, 'config.json')));
    assert.match(rows[0], /reviewUpstream.*seed only reaches new installations.*an https URL, for example https:\/\/chatgpt\.com\/backend-api\/codex/);
    assert.equal(rows[1], 'Run was not started; quota was not spent');
    assert.equal(rows[2], orderDiagnosticMessage('next-action', { variant: 'runner-fault' }));
    return;
  }
  const receipt = output.stdout.split(/\r?\n/).find((part) => part.startsWith('RUN='));
  assert.ok(receipt, output.stdout);
  return receipt.slice(4).split(' order-id=')[0];
}

function assertOrder(dir, upstream) {
  const worker = json(dir, 'worker.json');
  assert.equal(worker.review_upstream, upstream);
  const env = read(dir, 'env.json');
  assert.doesNotMatch(env, /reviewUpstream|review_upstream/);
  if (upstream !== null) {
    assert.ok(!JSON.stringify(worker.args).includes(upstream));
    assert.ok(!env.includes(upstream));
  }
}

function folders(tree) {
  if (!fs.existsSync(tree.runs)) return [];
  return fs.readdirSync(tree.runs, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((project) => fs.readdirSync(path.join(tree.runs, project.name), { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => path.join(project.name, entry.name)));
}

test('workerOrder serializes the upstream for review and null for every other agent', () => {
  for (const [agent, expected] of [
    ['codex-review', UPSTREAM], ['codex-scout', null], ['codex-build', null],
    ['codex-advisor', null], ['codex-arbiter', null],
  ]) {
    const order = JSON.parse(JSON.stringify(workerOrder({ agent, reviewUpstream: UPSTREAM })));
    assert.equal(order.review_upstream, expected, agent);
  }
});

test('a fresh review freezes the validated upstream only in worker.json', () => {
  const tree = fixture();
  put(tree.home, 'config.json', { reviewUpstream: UPSTREAM + '/' });
  assertOrder(launch(tree), UPSTREAM);
});

test('missing upstream refuses a fresh review before probe or run registration and leaves scout unaffected', () => {
  const tree = fixture();
  put(tree.home, 'config.json', {});
  launch(tree, { refuse: true });
  assert.deepEqual(folders(tree), []);
  assertOrder(launch(tree, { agent: 'codex-scout' }), null);
});

function stopParent(parentDir) {
  const status = json(parentDir, 'status.json');
  const stoppedAt = new Date().toISOString();
  const meta = {
    agent: 'codex-review', phase: status.phase, status: 'FAIL', result_ok: false, session_id: THREAD,
    continuation_eligibility: { automatic: { allowed: true } },
    situation: { kind: 'silent-stall-candidate' },
    stop: { trigger: 'deadline', tree_stop: { state: 'stopped' },
      session: { state: 'observed', last_record_at: stoppedAt } },
  };
  put(parentDir, 'status.json', { ...status, state: 'finished' });
  put(parentDir, 'meta.json', meta);
  fs.writeFileSync(path.join(parentDir, 'events.jsonl'),
    JSON.stringify({ type: 'thread.started', thread_id: THREAD }) + '\n', 'utf8');
  return { status, meta, stoppedAt };
}

test('a manual review resume requires the current upstream and freezes its own value', () => {
  const tree = fixture();
  put(tree.home, 'config.json', { reviewUpstream: UPSTREAM });
  const parentDir = launch(tree);
  const { status, stoppedAt } = stopParent(parentDir);
  const startedAt = status.started_at;
  const day = new Date(startedAt);
  const sessions = path.join(tree.codexHome, 'sessions', String(day.getFullYear()),
    String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `rollout-${startedAt.slice(0, 19).replaceAll(':', '-')}-${THREAD}.jsonl`),
    JSON.stringify({ timestamp: stoppedAt, ordinal: 1, type: 'session_meta', payload: { id: THREAD } }) + '\n',
    'utf8');

  const grant = { kind: 'resume', run: path.basename(parentDir), reason: 'finish the stopped review' };
  const before = folders(tree);
  put(tree.home, 'config.json', {});
  launch(tree, { grant, refuse: true });
  assert.deepEqual(folders(tree), before);

  const current = 'https://current.example.test/backend';
  put(tree.home, 'config.json', { reviewUpstream: current });
  const resumed = launch(tree, { grant });
  assert.equal(json(resumed, 'worker.json').resume.resumed_from, grant.run);
  assertOrder(resumed, current);
  assertOrder(parentDir, UPSTREAM);
});

function automaticParent(upstream) {
  const root = makeTempTree('recovery-review-upstream-');
  const parentDir = path.join(root, 'parent');
  fs.mkdirSync(parentDir);
  const identity = {
    agent: 'codex-review', phase: 'default', order_id: 'review-upstream', repo: root, slug: 'review-upstream',
  };
  put(parentDir, 'status.json', { ...identity, task_hash: 'frozen', started_at: new Date().toISOString() });
  put(parentDir, 'worker.json', {
    ...identity, is_git_repo: true, profile: { model: 'frozen-review', effort: 'high' },
    recovery_policy: { budget_ms: 60_000 }, read_prompt_protocol: READ_PROMPT_PROTOCOL,
    review_upstream: upstream,
  });
  const { meta, stoppedAt } = stopParent(parentDir);
  fs.writeFileSync(path.join(parentDir, 'scope.txt'), 'source.mjs\n', 'utf8');
  fs.writeFileSync(path.join(parentDir, 'task.md'), '# Frozen review\n', 'utf8');
  put(parentDir, 'schema.json', { type: 'object' });
  put(parentDir, 'env.json', { hooks: false, plugins: false });
  return { parentDir, meta, readSession: () => ({ state: 'observed', last_record_at: stoppedAt }) };
}

function reserveWithoutConfig(options) {
  const readFile = fs.readFileSync;
  const guard = mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.notEqual(path.basename(String(file)), 'config.json');
    return readFile(file, ...args);
  });
  try {
    return reserveRecoveryChild(options);
  } finally {
    guard.mock.restore();
  }
}

test('automatic child copies the parent review upstream into its own worker.json', () => {
  const options = automaticParent(UPSTREAM);
  const result = reserveWithoutConfig(options);
  assert.equal(result.reserved, true, JSON.stringify(result));
  assertOrder(result.childDir, UPSTREAM);
  assert.equal(result.order.review_upstream, UPSTREAM);
});

test('automatic review recovery refuses a missing or invalid parent upstream without creating a child', () => {
  for (const upstream of [undefined, null, 'http://review.example.test', 'https://review.example.test/?secret=1']) {
    const options = automaticParent(upstream);
    const status = read(options.parentDir, 'status.json');
    assert.deepEqual(reserveWithoutConfig(options), {
      reserved: false, reason: 'inputs-unusable', details: { reasons: ['review-upstream-missing-or-invalid'] },
    });
    assert.deepEqual(fs.readdirSync(path.dirname(options.parentDir)), ['parent']);
    assert.equal(read(options.parentDir, 'status.json'), status);
  }
});
