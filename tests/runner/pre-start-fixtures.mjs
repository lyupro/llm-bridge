/** Holds the mocked-launcher helpers shared by the pre-start tests and the receipt goldens. */
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import path from 'node:path';
import { orderInvocation } from './order-invocation.mjs';

const LAUNCHER = new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url).href;

function mockedLauncher(source, args, env, cwd) {
  const script = `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
${source}
syncBuiltinESMExports();
// raw argv: the launcher harness preserves the helper transport arguments (Plan_63 D8).
process.argv = [process.execPath, ${JSON.stringify(LAUNCHER)}, ...${JSON.stringify(args)}];
const { launcher } = await import(${JSON.stringify(LAUNCHER)});
// run-codex.mjs maps a runner refusal to its own exit code (its RunnerUsageError branch).
// A harness that skips that mapping turns every die() into an uncaught crash, and the stack lands
// in the assertion instead of the refusal — Plan_58 acceptance, 2026-09-20.
try {
  const exitCode = await launcher();
  if (exitCode !== undefined) process.exitCode = exitCode;
} catch (error) {
  if (typeof error?.exitCode !== 'number') throw error;
  process.exitCode = error.exitCode;
}
`;
  // raw argv: Node evaluates process mocks, not an order (Plan_63 D8).
  return spawnSync(process.execPath, isolatedNodeArgs(makeAccountProfile(), ['--input-type=module', '-e', script]), {
    cwd,
    env: { ...process.env, ...env },
    input: '',
    encoding: 'utf8',
  });
}

function baseArgs(agent, repo, orderId, task) {
  return orderInvocation({
    agent, order: { repository: repo, slug: 'pre-start-test', 'order id': orderId,
      ...(agent === 'codex-build' ? { scope: 'src/**' } : {}) },
    advice: agent === 'codex-build' ? 'mechanical' : undefined,
    task, dir: path.dirname(repo),
  }).argv;
}

export { baseArgs, mockedLauncher };
