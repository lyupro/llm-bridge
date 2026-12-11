/** Plan_85 D29/D38: observe the sandbox handshake now and require it when delivery is enabled. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { withActionRow } from '../../src/home/lib/runner/args.mjs';
import { gitReadPreflightDecision } from '../../src/home/lib/runner/launcher.mjs';
import { GIT_READ_PREFLIGHT_EVIDENCE_FILE } from '../../src/home/lib/runner/git-read-preflight-evidence.mjs';
import { SANDBOX_PROBE_MARKER } from '../../src/home/lib/runner/sandbox-probe.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { writeReviewHome } from '../meta/test-fixtures.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';

const launcherUrl = new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url).href;
const command = 'llm-bridge git-read --handshake';

for (const [result, description] of [
  [{ outcome: 'refused', cause: 'spawn-failed', command }, /spawn-failed/],
  [{ outcome: 'refused', cause: 'timeout', command }, /timeout/],
  [{ outcome: 'refused', cause: 'exit-status', command, expected: 0, observed: 2 }, /exit-status/],
  [{ outcome: 'refused', cause: 'malformed-output', command, observed: 'two\nlines' }, /malformed-output/],
  [{ outcome: 'refused', cause: 'command-protocol-mismatch', command }, /command-protocol-mismatch/],
  [{ outcome: 'refused', cause: 'home-protocol-mismatch', command }, /home-protocol-mismatch/],
  [{ outcome: 'refused', cause: 'home-root-mismatch', command }, /home-root-mismatch/],
  [{ outcome: 'refused', cause: 'home-id-mismatch', command }, /home-id-mismatch/],
  [{ outcome: 'skipped' }, /not verified on this platform/],
  [new Error('failed to read the home'), /exception/],
  [{ outcome: 'unexpected' }, /unknown-result/],
  [undefined, /unknown-result/],
]) {
  test(`D38 observes and enforces ${description} for ${result?.outcome ?? typeof result}`, () => {
    const observed = gitReadPreflightDecision({ result, delivery: false });
    assert.deepEqual(Object.keys(observed), ['warn']);
    assert.match(observed.warn, description);
    assert.match(observed.warn, /Key delivery is off; the launch continues\. Refresh the llm-bridge CLI/);
    assert.doesNotMatch(observed.warn, /[\r\n]/);
    assert.ok(observed.warn.length <= 300);

    const enforced = gitReadPreflightDecision({ result, delivery: true });
    assert.deepEqual(Object.keys(enforced), ['refuse']);
    assert.match(enforced.refuse, /^git-evidence-unavailable:/);
    assert.match(enforced.refuse, description);
    if (result?.command) assert.ok(enforced.refuse.includes(`command: ${result.command}`));
    if (result?.expected !== undefined) assert.ok(enforced.refuse.includes(`expected: ${result.expected}`));
    if (result?.observed !== undefined) assert.ok(enforced.refuse.includes(`observed: ${String(result.observed).replace(/\s+/g, ' ')}`));
    if (result instanceof Error) assert.ok(enforced.refuse.includes(result.message));
  });
}

test('D38 accepts a successful check silently in both delivery modes', () => {
  for (const delivery of [false, true]) {
    assert.deepEqual(gitReadPreflightDecision({ result: { outcome: 'ok' }, delivery }), {});
  }
});

test('a missing process exit status remains visible as a null observation', () => {
  const result = { outcome: 'refused', cause: 'exit-status', command, expected: 0, observed: null };
  assert.match(gitReadPreflightDecision({ result, delivery: false }).warn, /: null\)/);
  assert.match(gitReadPreflightDecision({ result, delivery: true }).refuse, /observed: null$/);
});

test('D38 caps multiline stderr evidence without losing the repair instruction', () => {
  const { warn } = gitReadPreflightDecision({ delivery: false, result: {
    outcome: 'refused', cause: 'spawn-failed', command, stderrTail: `first\r\nsecond ${'x'.repeat(300)}`,
  } });
  assert.match(warn, /first second/);
  assert.doesNotMatch(warn, /[\r\n]/);
  assert.ok(warn.length <= 300);
  assert.match(warn, /from the same installation before key delivery is enabled\.$/);
});

test('the preflight refusal uses the registered action with the operator recovery steps', () => {
  const variant = 'git-read-preflight';
  const action = orderDiagnosticMessage('next-action', { variant });
  assert.match(action, /^Action: nothing was started and no quota was spent/);
  assert.match(action, /inside the Codex sandbox does not reach this installation/);
  assert.match(action, /refresh that CLI or this installation, then repeat the same order/);
  const { refuse } = gitReadPreflightDecision({ result: { outcome: 'skipped' }, delivery: true });
  assert.equal(withActionRow(refuse, variant).split('\n').at(-1), action);
});

function launch({ root, agent, handshake }) {
  const repo = path.join(root, 'repo');
  const home = writeReviewHome(path.join(root, 'home'));
  const traceFile = path.join(root, 'calls.txt');
  const build = agent === 'codex-build';
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'existing.mjs'), 'export default 1;\n', 'utf8');
  const { argv } = orderInvocation({
    agent, order: { repository: repo, slug: 'git-read-gate', 'order id': 'git-read-gate',
      ...(build ? { scope: 'existing.mjs' } : {}) },
    advice: build ? 'mechanical' : undefined,
    task: 'Git-read gate fixture', dir: root,
  });
  const script = `
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
${launcherProcessMocks({ worker: 'spawn', probe: 'marker', handshake })}
// Select a probed platform while still using the real host transport on Windows.
if (process.platform !== 'win32') Object.defineProperty(process, 'platform', { value: 'linux' });
for (const method of ['spawn', 'spawnSync']) {
  const spawn = childProcess[method];
  childProcess[method] = (command, args = [], options) => {
    const livenessProbe = launcherMocksIsProbe(args) && args.join(' ').includes(${JSON.stringify(`echo ${SANDBOX_PROBE_MARKER}`)});
    const step = launcherMocksIsHandshake(args) ? 'handshake' : livenessProbe ? 'probe' : null;
    if (step) fs.appendFileSync(${JSON.stringify(traceFile)}, step + '\\n', 'utf8');
    return spawn(command, args, options);
  };
}
syncBuiltinESMExports();
const { launcher } = await import(${JSON.stringify(launcherUrl)});
process.exitCode = await launcher(${JSON.stringify(argv)});
`;
  const output = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repo, env: { ...process.env, LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: path.join(root, 'runs') },
    encoding: 'utf8', timeout: 20_000, windowsHide: true,
  });
  assert.equal(output.status, 0, output.error?.message ?? `${output.stdout}\n${output.stderr}`);
  const receipt = /^RUN=(.+) order-id=git-read-gate\r?$/m.exec(output.stdout);
  assert.ok(receipt, output.stdout);
  return { runDir: receipt[1], stderr: output.stderr, steps: fs.readFileSync(traceFile, 'utf8').trimEnd().split('\n') };
}

test('delivery off warns exactly once and continues from a refused handshake to the sandbox probe', () =>
  withTempTree('git-read-gate-refused-', (root) => {
    const { stderr, steps } = launch({ root, agent: 'codex-review',
      handshake: { status: 2, stdout: '', stderr: 'unknown command "git-read"\n' } });
    assert.match(stderr, /^Git-read preflight: exit-status[^\r\n]*Key delivery is off[^\r\n]*\r?\n$/);
    assert.deepEqual(steps, ['handshake', 'probe']);
  }));

test('delivery off silently proceeds from a successful handshake to the sandbox probe', () =>
  withTempTree('git-read-gate-ok-', (root) => {
    const { stderr, steps } = launch({ root, agent: 'codex-review' });
    assert.equal(stderr, '');
    assert.deepEqual(steps, ['handshake', 'probe']);
  }));

test('codex-build reaches the sandbox probe without running the git-read handshake', () =>
  withTempTree('git-read-gate-build-', (root) => {
    const { stderr, steps } = launch({ root, agent: 'codex-build' });
    assert.equal(stderr, '');
    assert.deepEqual(steps, ['probe']);
  }));

test('only the read-only run records the refused git-read preflight', async () => {
  await withTempTree('git-read-evidence-review-', (root) => {
    const { runDir } = launch({ root, agent: 'codex-review',
      handshake: { status: 2, stdout: '', stderr: 'unknown command "git-read"\n' } });
    const evidence = JSON.parse(fs.readFileSync(path.join(runDir, GIT_READ_PREFLIGHT_EVIDENCE_FILE), 'utf8'));
    assert.equal(evidence.enforcement, 'observe');
    assert.equal(evidence.outcome, 'refused');
    assert.equal(evidence.cause, 'exit-status');
    assert.equal(evidence.observed, 2);
    assert.ok(Number.isFinite(evidence.elapsed_ms) && evidence.elapsed_ms >= 0);
  });
  await withTempTree('git-read-evidence-build-', (root) => {
    const { runDir } = launch({ root, agent: 'codex-build' });
    assert.ok(fs.existsSync(runDir));
    assert.equal(fs.existsSync(path.join(runDir, GIT_READ_PREFLIGHT_EVIDENCE_FILE)), false);
  });
});
