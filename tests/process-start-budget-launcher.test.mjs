/** OW-149 D2 command proofs through the installed launcher and hook entry points. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveProjectRunsDir } from '../src/home/lib/runner/project-dir.mjs';
import { EXIT } from '../src/home/lib/runner/exit-codes.mjs';
import { isolatedNodeArgs, makeAccountProfile } from './account-root/launch.mjs';
import { firstStdoutReceiptDir } from '../src/home/lib/run-receipts.mjs';
import { run, running } from './runner/attach-fixtures.mjs';
import { launcherProcessMocks } from './runner/launcher-mocks.mjs';
import { orderInvocation } from './runner/order-invocation.mjs';
import { makeTempTree } from './temp-tree.mjs';
import { countProcessStarts, isolatedCommandTest } from './process-start-counter.mjs';

const HOME_SOURCE = fileURLToPath(new URL('../src/home/', import.meta.url));
const MAIN = new URL('../bin/llm-bridge.mjs', import.meta.url).href;
const COUNTER = new URL('./process-start-counter.mjs', import.meta.url).href;
const OLD = '2001-01-01T00:00:00.000Z';
const SAMPLED = '2026-07-01T10:20:30.000Z';
const FINISHED = '2020-07-01_000000_finished';
const ORDER = 'OW-149-fixture';
const SLUG = 'process-budget';

function fixture() {
  const root = makeTempTree('command-process-budget-');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codex-home');
  const runs = path.join(root, 'runs');
  for (const dir of [repo, codexHome]) fs.mkdirSync(dir);
  fs.cpSync(HOME_SOURCE, home, { recursive: true });
  fs.writeFileSync(path.join(home, 'package.json'), '{"version":"0.0.0"}', 'utf8');
  fs.writeFileSync(path.join(home, 'config.json'), '{"settlementMarking":false}', 'utf8');
  const pids = [process.pid, process.ppid];
  for (const pid of pids) process.kill(pid, 0);
  return {
    root, repo, pids, project: resolveProjectRunsDir(runs, repo).dir,
    env: { HOME: root, USERPROFILE: root, LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: runs,
      CODEX_HOME: codexHome, GIT_CEILING_DIRECTORIES: root },
  };
}

function command(tree, args, { fail, input = '', allowWorker = false, allowProbe = false }) {
  const script = `
import childProcess from 'node:child_process';
${args[0] === 'run' ? launcherProcessMocks({ worker: allowWorker ? 'spawn' : 'forbidden', probe: allowProbe ? 'marker' : 'forbidden' }) : ''}
const { installProcessStartCounter } = await import(${JSON.stringify(COUNTER)});
const { calls } = installProcessStartCounter({
  starts: new Map(${JSON.stringify(tree.pids.map((pid) => [pid, SAMPLED]))}),
  fail: ${fail},
});
process.on('exit', () => process.stderr.write('\\nPROCESS_STARTS=' + JSON.stringify(calls) + '\\n'));
const { main } = await import(${JSON.stringify(MAIN)});
process.exitCode = await main(process.argv.slice(1));
`;
  const nodeArgs = isolatedNodeArgs(makeAccountProfile(), ['--input-type=module', '-e', script, '--', ...args]);
  const result = spawnSync(process.execPath, nodeArgs, {
    cwd: tree.repo, env: { ...process.env, ...tree.env }, input, encoding: 'utf8', windowsHide: true, timeout: 20_000,
  });
  assert.ifError(result.error);
  const receipt = /^PROCESS_STARTS=(.*)$/m.exec(result.stderr);
  assert.ok(receipt, result.stderr + result.stdout);
  const calls = JSON.parse(receipt[1]);
  assert.deepEqual(calls.map(({ kind }) => kind), ['listing'],
    `${args[0]} started ${calls.length} queries\n${calls.map(({ stack }) => stack).join('\n')}\n${result.stderr}`);
  return { ...result, stderr: result.stderr.replace(receipt[0], '') };
}

function otherWorkers(tree) {
  return tree.pids.map((pid, index) => run(tree.project, `2020-06-01_000000_other-${index}`, running(tree.repo, {
    pid, process_started_at: OLD, order_id: `other-${index}`, slug: `other-${index}`,
  })));
}

function invocation(tree, grant, extra = []) {
  const { argv } = orderInvocation({
    agent: 'codex-build', dir: tree.root,
    order: { repository: tree.repo, 'order id': ORDER, slug: SLUG, scope: 'file.txt' },
    advice: 'mechanical', task: 'Check the fixture file.', grant,
  });
  fs.writeFileSync(path.join(tree.repo, 'file.txt'), 'fixture\n', 'utf8');
  return ['run', ...argv, ...extra];
}

function assertWorkers(dirs, preserved) {
  for (const dir of dirs) {
    const status = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    assert.equal(status.state, preserved ? 'running' : 'abandoned', dir);
    assert.equal(fs.existsSync(path.join(dir, 'meta.json')), !preserved, dir);
    assert.equal(fs.existsSync(path.join(dir, 'reply.txt')), false, dir);
  }
}

function finishedRun(tree, { name = FINISHED, pid, start, reply }) {
  return run(tree.project, name, {
    state: 'finished', agent: 'codex-build', repo: tree.repo, slug: SLUG, order_id: ORDER,
    pid, process_started_at: start, started_at: '2020-07-01T00:00:00.000Z',
  }, {
    'meta.json': '{"status":"OK"}\n', ...(reply ? { 'reply.txt': reply } : {}),
  });
}

for (const fail of process.argv[2] === '--process-budget-case' ? [] : [false, true]) {
  const listing = fail ? 'failed listing' : 'successful listing';
  test(`launcher uses one ${listing} for sweep and build admission`, () => {
    const tree = fixture();
    const dirs = otherWorkers(tree);
    const result = command(tree, invocation(tree), { fail, allowWorker: !fail, allowProbe: true });
    assert.equal(result.status, fail ? EXIT.FAIL : EXIT.OK, result.stderr + result.stdout);
    assertWorkers(dirs, fail);
    const launched = firstStdoutReceiptDir(result.stdout);
    if (fail) {
      assert.equal(Boolean(launched), false, result.stdout);
      assert.match(result.stdout + result.stderr, /two writing runs in one tree are prohibited; process identity could not be confirmed/);
    } else {
      assert.ok(launched, result.stdout);
      assert.ok(fs.existsSync(path.join(launched, 'status.json')));
    }
  });

  test(`continuation shares one ${listing} and refuses while the prior worker may still write`, () => {
    const tree = fixture();
    const dirs = otherWorkers(tree);
    const prior = finishedRun(tree, { pid: tree.pids[0], start: SAMPLED, reply: 'OK — prior reply\n' });
    const args = invocation(tree, { kind: 'continue', run: FINISHED, reason: 'complete the requested checks' });
    const result = command(tree, args, { fail });
    assert.equal(result.status, EXIT.USAGE, result.stderr + result.stdout);
    assert.match(result.stdout + result.stderr, /continue:` is refused: previous run .*worker may still be editing/s);
    assertWorkers(dirs, fail);
    assert.deepEqual(fs.readdirSync(prior).sort(), ['meta.json', 'reply.txt', 'status.json']);
    assert.equal(fs.readdirSync(tree.project, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^20\d\d-/.test(entry.name)).length, 3);
  });

  test(`attach judges finished candidates with one ${listing}`, () => {
    const tree = fixture();
    const reply = 'OK — saved command proof';
    finishedRun(tree, { pid: tree.pids[0], start: OLD, reply: reply + '\n' });
    const candidates = tree.pids.map((pid, index) => finishedRun(tree, {
      name: `${FINISHED}-new-${index}`, pid, start: OLD,
    }));
    const snapshot = (dir) => fs.readdirSync(dir).sort().map((file) => [file, fs.readFileSync(path.join(dir, file))]);
    const before = candidates.map(snapshot);
    const result = command(tree, invocation(tree, undefined, ['--no-wait']), { fail });
    assert.equal(result.status, fail ? EXIT.PENDING : EXIT.OK, result.stderr + result.stdout);
    if (fail) {
      assert.ok(result.stdout.includes(path.basename(candidates.at(-1))), result.stdout);
      assert.match(result.stdout, /pending|still/i);
      assert.ok(!result.stdout.includes(reply));
    } else {
      assert.ok(result.stdout.includes(reply), result.stdout);
    }
    assert.deepEqual(candidates.map(snapshot), before);
  });

  test(`worktree-lock judges several runs with one ${listing}`, () => {
    const tree = fixture();
    const dirs = otherWorkers(tree);
    const input = JSON.stringify({
      hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(tree.repo, 'file.txt') },
      cwd: tree.repo,
    });
    const result = command(tree, ['hook', 'worktree-lock'], { fail, input });
    assert.equal(result.status, EXIT.OK, result.stderr);
    if (fail) {
      const { hookSpecificOutput } = JSON.parse(result.stdout);
      assert.equal(hookSpecificOutput.permissionDecision, 'deny');
      assert.match(hookSpecificOutput.permissionDecisionReason, /held by live run folder/);
    } else {
      assert.equal(result.stdout, '');
    }
    assertWorkers(dirs, true);
  });
}

isolatedCommandTest(test, import.meta.url, 'counter detects a deliberate second independent lookup', async (t) => {
  const calls = countProcessStarts(t, { starts: new Map([[process.pid, SAMPLED]]) });
  const { processIdentity, probeProcessStart } = await import('../src/home/lib/process-identity.mjs');
  assert.equal(processIdentity({ pid: process.pid, process_started_at: SAMPLED }), 'alive');
  assert.equal(probeProcessStart(process.pid), Date.parse(SAMPLED));
  assert.deepEqual(calls.map(({ kind }) => kind), ['listing', 'single']);
});
