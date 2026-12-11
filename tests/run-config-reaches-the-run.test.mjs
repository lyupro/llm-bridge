/** Guards that the launcher reads the operator's home config before assembling a run. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withTempTree } from './temp-tree.mjs';
import { orderDiagnosticMessage } from '../src/home/lib/order-diagnostics.mjs';
import { launcherProcessMocks } from './runner/launcher-mocks.mjs';
import { orderInvocation } from './runner/order-invocation.mjs';

const RUN_ENV = new URL('../src/home/lib/runner/run-env.mjs', import.meta.url).href;
const CODEX_ARGS = new URL('../src/home/lib/runner/codex-args.mjs', import.meta.url).href;
const LAUNCHER = new URL('../src/home/lib/runner/launcher.mjs', import.meta.url).href;

test('the operator home profile reaches the assembled Codex command', async () => {
  await withTempTree('codex-brand-home-', async (brandHome) => {
    const model = 'operator-pinned-model';
    const effort = 'xhigh';
    fs.writeFileSync(
      path.join(brandHome, 'config.json'),
      `${JSON.stringify({ models: { build: { model, effort } } }, null, 2)}\n`,
    );

    const source = `
      import { loadRunEnv } from ${JSON.stringify(RUN_ENV)};
      import { codexArgs } from ${JSON.stringify(CODEX_ARGS)};
      loadRunEnv();
      const args = codexArgs(
        { agent: 'codex-build', repo: process.cwd() },
        ${JSON.stringify(path.join(brandHome, 'run'))},
        true,
      );
      process.stdout.write(JSON.stringify(args));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      encoding: 'utf8',
      env: { ...process.env, LLM_BRIDGE_HOME: brandHome },
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    const args = JSON.parse(result.stdout);
    assert.equal(args[args.indexOf('-m') + 1], model);
    assert.ok(args.includes(`model_reasoning_effort=${effort}`));
  });
});

test('an edit to the installed reviewUpstream reaches worker.json for a review launch', async () => {
  await withTempTree('review-config-reaches-run-', (root) => {
    const home = path.join(root, 'installed-home');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(home);
    fs.mkdirSync(repo);
    const init = spawnSync('git', ['init', '--quiet'], { cwd: repo, encoding: 'utf8', windowsHide: true });
    assert.equal(init.status, 0, init.stderr || init.error?.message);
    fs.writeFileSync(path.join(repo, 'source.mjs'), 'export default 1;\n', 'utf8');
    const configPath = path.join(home, 'config.json');
    fs.writeFileSync(configPath, '{"reviewUpstream":"https://original.example.test/api"}\n', 'utf8');
    const edited = 'https://edited.example.test/backend';
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.reviewUpstream = edited;
    fs.writeFileSync(configPath, JSON.stringify(config), 'utf8');

    const { argv } = orderInvocation({
      agent: 'codex-review', order: { repository: repo, 'order id': 'review-config-reaches-run' }, dir: root,
    });
    const source = `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      ${launcherProcessMocks({ worker: 'spawn', probe: 'marker' })}
      syncBuiltinESMExports();
      const { launcher } = await import(${JSON.stringify(LAUNCHER)});
      process.exitCode = await launcher(${JSON.stringify(argv)});
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: repo, input: '', encoding: 'utf8', timeout: 10_000, windowsHide: true,
      env: { ...process.env, LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: path.join(root, 'runs') },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
    const receipt = result.stdout.split(/\r?\n/).find((row) => row.startsWith('RUN='));
    assert.ok(receipt, result.stdout);
    const runDir = receipt.slice(4).split(' order-id=')[0];
    const order = JSON.parse(fs.readFileSync(path.join(runDir, 'worker.json'), 'utf8'));
    assert.equal(order.review_upstream, edited);
  });
});

for (const [label, content, message] of [
  ['malformed JSON', '{', /cannot be parsed as JSON/],
  ['invalid setting', '{"hooks":"on"}', /true or false/],
]) {
  test(`loadRunEnv refuses ${label} with one final runner-fault Action`, async () => {
    await withTempTree('run-env-refusal-', async (home) => {
      fs.writeFileSync(path.join(home, 'config.json'), content);
      const source = `import { loadRunEnv } from ${JSON.stringify(RUN_ENV)}; loadRunEnv();`;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
        encoding: 'utf8', env: { ...process.env, LLM_BRIDGE_HOME: home },
      });
      assert.equal(result.status, 1, result.stderr || result.stdout);
      assert.equal(result.stderr, '');
      const rows = result.stdout.trimEnd().split(/\r?\n/);
      assert.match(rows[0], /^FAIL — /);
      assert.match(rows[0], message);
      assert.equal(rows[1], 'Run was not started; quota was not spent');
      const action = orderDiagnosticMessage('next-action', { variant: 'runner-fault' });
      assert.deepEqual(rows.filter((row) => row.startsWith('Action:')), [action]);
      assert.equal(rows.at(-1), action);
      assert.equal(rows.length, 3);
    });
  });
}
