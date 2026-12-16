/** Traces the Plan_86 D3 pre-start guard through the launcher. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { once } from 'node:events';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { resolveProjectRunsDir } from '../../src/home/lib/runner/project-dir.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';
import { READINESS_RELEASE, WORKER_RELEASE, RELEASE_FILE, writeReleases } from './fixtures/codex-home-root-guard/releases.mjs';

const ENTRY = new URL('../../src/home/lib/run-codex.mjs', import.meta.url).href;
const SLUG = 'home-root-guard';
const ORDER = 'home-root-guard-order';
const PARENT = '2026-02-01_120000_home-root-guard';
const CONTINUED = '2026-02-01_130000_home-root-guard';
const READINESS = ['readiness version', 'readiness login'];
const action = (variant) => orderDiagnosticMessage('next-action', { variant });
const workerStdout = WORKER_RELEASE.versionLine + '\n';
const captures = {
  listed: { status: 0, stdout: workerStdout },
  signal: { status: 0, signal: 'SIGTERM', stdout: workerStdout },
  nonzero: { status: 1, stdout: workerStdout },
  multiline: { status: 0, stdout: workerStdout + 'extra\n' },
  stderr: { status: 0, stdout: '', stderr: workerStdout },
  unlisted: { status: 0, stdout: READINESS_RELEASE.versionLine + '\n' },
};

function fixture() {
  const root = makeTempTree('home-root-guard-launcher-');
  const repo = path.join(root, 'repo');
  const runsRoot = path.join(root, 'runs');
  const list = path.join(root, RELEASE_FILE);
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'existing.mjs'), 'export default 1;\n', 'utf8');
  writeReleases(list, WORKER_RELEASE);
  // A real file inside the suite's temp root: the probes now spawn this pinned path, and the suite
  // guard refuses a pinned Codex that does not exist under LLM_BRIDGE_TEST_TMP.
  const executable = path.join(root, 'fixture bin', 'codex.cmd');
  fs.mkdirSync(path.dirname(executable));
  fs.writeFileSync(executable, '@echo off\r\n', 'utf8');
  return {
    root, repo, list, runsRoot, executable, project: resolveProjectRunsDir(runsRoot, repo).dir,
    trace: path.join(root, 'trace'),
  };
}

function priorRun(tree, name, extra = {}) {
  const dir = path.join(tree.project, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
    state: 'finished', agent: 'codex-build', repo: tree.repo, slug: SLUG, order_id: ORDER,
    started_at: name === PARENT ? '2026-02-01T12:00:00Z' : '2026-02-01T13:00:00Z', ...extra,
  }), 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), '{"status":"FAIL","reason":"fixture"}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'reply.txt'), 'fixture reply\n', 'utf8');
}

function folders(tree) {
  return fs.readdirSync(tree.project, { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

function calls(tree) {
  return fs.existsSync(tree.trace) ? fs.readFileSync(tree.trace, 'utf8').trimEnd().split('\n') : [];
}

function invocation(tree, { grant, capture = 'listed', readinessRefuses = false } = {}) {
  const { argv } = orderInvocation({
    agent: 'codex-build',
    order: { repository: tree.repo, slug: SLUG, 'order id': ORDER, scope: 'existing.mjs' },
    grant: grant ? { kind: grant, run: PARENT, reason: 'repeat the fixture pass' } : undefined,
    advice: 'mechanical', task: 'Check the fixture file.', dir: tree.root,
  });
  // Plan_86 D3 observes guard calls separately from captures while keeping the real identity and list reader.
  const guardWrapper = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { codexHomeRootRefusal as guard } from ORIGINAL_URL;
import { lookupRelease } from READER_URL;
const trace = ${JSON.stringify(tree.trace)};
const mode = ${JSON.stringify(capture)};
export async function codexHomeRootRefusal(input) {
  assert.deepEqual(input.codex, {
    executable: ${JSON.stringify(tree.executable)},
    versionLine: ${JSON.stringify(READINESS_RELEASE.versionLine)},
  });
  fs.appendFileSync(trace, 'guard\\n', 'utf8');
  return guard({
    ...input, platform: 'win32',
    lookup: (input) => lookupRelease({ ...input, file: ${JSON.stringify(tree.list)} }),
    run: async () => {
      fs.appendFileSync(trace, 'guard version\\n', 'utf8');
      if (mode === 'throw') throw new Error('fixture spawn failed');
      if (mode === 'hold') {
        process.send('held in version capture');
        await new Promise((resolve) => setTimeout(resolve, 20_000));
      }
      if (mode === 'timeout' || mode === 'overflow') {
        const code = mode === 'timeout' ? 'ETIMEDOUT' : 'ENOBUFS';
        return { status: 0, stdout: ${JSON.stringify(workerStdout)}, error: Object.assign(new Error(mode), { code }) };
      }
      return ${JSON.stringify(captures)}[mode];
    },
  });
}
`;
  const availabilityWrapper = `
import fs from 'node:fs';
import { probeCodexAvailability as probe } from ORIGINAL_URL;
export function probeCodexAvailability() {
  return probe({
    platform: 'win32',
    resolve: () => ${JSON.stringify(tree.executable)},
    run: (_command, args) => {
      const version = args.at(-1).endsWith('--version"');
      fs.appendFileSync(${JSON.stringify(tree.trace)}, (version ? 'readiness version' : 'readiness login') + '\\n', 'utf8');
      if (version && ${readinessRefuses}) throw new Error('fixture readiness failure');
      return { status: 0, stdout: version ? ${JSON.stringify(READINESS_RELEASE.versionLine)} : '', stderr: '' };
    },
  });
}
`;
  const source = `
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
${launcherProcessMocks({ worker: 'error', probe: 'marker' })}
const trace = ${JSON.stringify(tree.trace)};
const record = (event) => fs.appendFileSync(trace, event + '\\n', 'utf8');
const fakeSpawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (args.includes('--worker')) record('worker');
  else if (launcherMocksIsProbe(args)) record('sandbox');
  else throw new Error('Unexpected spawn: ' + args.join(' '));
  return fakeSpawn(command, args, options);
};
syncBuiltinESMExports();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (specifier === './codex-availability.mjs' && context.parentURL?.endsWith('/preflight.mjs')) {
      const wrapper = ${JSON.stringify(availabilityWrapper)}.replace('ORIGINAL_URL', JSON.stringify(resolved.url));
      return { url: 'data:text/javascript,' + encodeURIComponent(wrapper), shortCircuit: true };
    }
    if (specifier !== './codex-home-root-guard.mjs') return resolved;
    const wrapper = ${JSON.stringify(guardWrapper)}
      .replace('ORIGINAL_URL', JSON.stringify(resolved.url))
      .replace('READER_URL', JSON.stringify(new URL('./codex-home-root-refusal-releases.mjs', resolved.url).href));
    return { url: 'data:text/javascript,' + encodeURIComponent(wrapper), shortCircuit: true };
  },
});
const { runCodexCommand } = await import(${JSON.stringify(ENTRY)});
process.exitCode = await runCodexCommand(process.argv.slice(1));
`;
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'CODEX_HOME')),
    CODEX_HOME: tree.repo, LLM_BRIDGE_RUNS_ROOT: tree.runsRoot,
  };
  return { args: ['--input-type=module', '-e', source, '--', ...argv], cwd: tree.root, env };
}

function launch({ args, cwd, env }) {
  return spawnSync(process.execPath, isolatedNodeArgs(makeAccountProfile(), [...args]), { cwd, env, encoding: 'utf8', timeout: 20_000, windowsHide: true });
}

for (const grant of [undefined, 'retry', 'continue']) {
  test(`a ${grant ?? 'fresh'} pass refuses before the sandbox probe or registration`, () => {
    const tree = fixture();
    if (grant) priorRun(tree, PARENT);
    const before = folders(tree);
    const result = launch(invocation(tree, { grant }));
    assert.equal(result.status, 1, result.stderr || String(result.error));
    assert.equal(result.stdout, '');
    const rows = result.stderr.trimEnd().split(/\r?\n/);
    assert.deepEqual(rows.filter((row) => row.startsWith('Action:')), [action('codex-home-root')]);
    assert.equal(rows.at(-1), action('codex-home-root'));
    assert.match(result.stderr, /The build never started and quota was not spent\./);
    assert.ok(rows.some((row) => row.includes(WORKER_RELEASE.versionLine)));
    assert.deepEqual(calls(tree), [...READINESS, 'guard', 'guard version']);
    assert.deepEqual(folders(tree), before);
  });
}

for (const grant of [undefined, 'continue']) {
  test(`the ${grant ?? 'ordinary'} attach route bypasses the guard`, () => {
    const tree = fixture();
    priorRun(tree, PARENT);
    if (grant) priorRun(tree, CONTINUED, { continued_from: PARENT });
    const before = folders(tree);
    const result = launch(invocation(tree, { grant }));
    assert.equal(result.status, 1, result.stderr || String(result.error));
    assert.match(result.stdout, /^ATTACH=/m);
    assert.deepEqual(calls(tree), []);
    assert.deepEqual(folders(tree), before);
  });
}

test('a readiness refusal bypasses the guard', () => {
  const tree = fixture();
  const result = launch(invocation(tree, { readinessRefuses: true }));
  assert.equal(result.status, 1, result.stderr || String(result.error));
  assert.ok(result.stderr.includes(action('availability-unconfirmed')), result.stderr);
  assert.deepEqual(calls(tree), ['readiness version']);
  assert.deepEqual(folders(tree), []);
});

for (const capture of ['timeout', 'throw', 'signal', 'nonzero', 'overflow', 'multiline', 'stderr', 'unlisted']) {
  test(`a ${capture} version capture continues to the normal sandbox stage`, () => {
    const tree = fixture();
    const result = launch(invocation(tree, { capture }));
    assert.equal(result.status, 1, result.stderr || String(result.error));
    assert.ok(!result.stderr.includes(action('codex-home-root')), result.stderr);
    const trace = calls(tree);
    assert.deepEqual(trace.slice(0, 5), [...READINESS, 'guard', 'guard version', 'sandbox']);
    assert.equal(trace.at(-1), 'worker');
  });
}

test('interrupting the launcher during version capture leaves no run folder or worker spawn', async () => {
  const tree = fixture();
  const { args, cwd, env } = invocation(tree, { capture: 'hold' });
  const child = spawn(process.execPath, isolatedNodeArgs(makeAccountProfile(), [...args]), { cwd, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  const closed = once(child, 'close');
  const timeout = setTimeout(() => child.kill(), 15_000);
  try {
    const [message] = await Promise.race([once(child, 'message'), closed]);
    assert.equal(message, 'held in version capture');
  } finally {
    clearTimeout(timeout);
    child.kill();
    await closed;
  }
  assert.deepEqual(calls(tree), [...READINESS, 'guard', 'guard version']);
  assert.deepEqual(folders(tree), []);
});
