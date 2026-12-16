/** Captures real runner output for OW-098 D5 so the behavior and contract prose share one source for receipt forms. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { collect } from '../../src/home/lib/write-meta.mjs';
import { fixture, run } from './attach-fixtures.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';

const LAUNCHER = new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url).href;

export function runContractFixture(t) {
  const root = fixture(t);
  const profile = makeAccountProfile();
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const runsRoot = path.join(root, 'runs');
  for (const dir of [home, repo, runsRoot]) fs.mkdirSync(dir);

  const orderId = 'contract-order-31';
  const slug = 'first-and-repeat';
  const agent = 'codex-scout';
  const task = path.join(root, 'task.md');
  fs.writeFileSync(task, [
    `order id: ${orderId}`, `repository: ${repo}`, `slug: ${slug}`,
    '', 'Describe the repository.', '', '## Questions', '', '1. What is in the repository?', '',
  ].join('\n'), 'utf8');
  const argv = ['--agent', agent, '--task-file', task];

  const starts = path.join(root, 'worker-starts.jsonl');
  fs.writeFileSync(starts, '', 'utf8');
  const child = `
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
${launcherProcessMocks({ worker: 'spawn', probe: 'marker', workerPid: 'parent' })}
const mockedSpawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  const worker = mockedSpawn(command, args, options);
  if (args?.[1] === '--worker') {
    fs.appendFileSync(${JSON.stringify(starts)}, JSON.stringify(args[2]) + '\\n', 'utf8');
  }
  return worker;
};
syncBuiltinESMExports();
const { launcher } = await import(${JSON.stringify(LAUNCHER)});
process.exitCode = await launcher(${JSON.stringify(argv)});
`;

  function invoke() {
    const { error, status: code, stdout, stderr, signal } = spawnSync(process.execPath,
      isolatedNodeArgs(profile, ['--input-type=module', '-e', child]), {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: runsRoot },
        timeout: 15_000,
        windowsHide: true,
      });
    if (error) throw error;
    if (signal) throw new Error(`Launcher stopped by ${signal}\n${stderr}`);
    return { code, stdout, stderr };
  }

  function workerStarts() {
    return fs.readFileSync(starts, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  const workerStatus = (runDir) => JSON.parse(fs.readFileSync(path.join(runDir, 'status.json'), 'utf8'));
  let released = false;
  function releaseFailure() {
    const [runDir] = workerStarts();
    if (!runDir || released) throw new Error('Release requires a held worker');
    // OW-098 D5 needs a deterministic gap between the launch exit and publication of the verdict.
    released = true;
    run(path.dirname(runDir), path.basename(runDir), workerStatus(runDir), {
      'meta.json': `${JSON.stringify({ status: 'FAIL' })}\n`,
      'reply.txt': 'FAIL — fixture worker completed\n',
    });
  }

  async function releaseWithArtifacts({ eventLines, stderr, files = {}, exitCode }) {
    const [runDir] = workerStarts();
    if (!runDir || released) throw new Error('Release requires a held worker');
    released = true;
    for (const [name, contents] of Object.entries(files)) {
      fs.writeFileSync(path.join(runDir, name), contents, 'utf8');
    }
    fs.writeFileSync(path.join(runDir, 'events.jsonl'), eventLines.map((line) => `${line}\n`).join(''), 'utf8');
    if (stderr !== undefined) fs.writeFileSync(path.join(runDir, 'stderr.log'), stderr, 'utf8');
    // OW-098 D5 needs collect to derive LIMIT from transport evidence.
    const result = await collect(runDir, agent, exitCode);
    fs.writeFileSync(path.join(runDir, 'reply.txt'), result.reply, 'utf8');
    return result;
  }

  function receiptValues(runDir) {
    const { pid: workerPid, started_at: started } = workerStatus(runDir);
    return { runDir, orderId, started, workerPid, agent, slug };
  }

  return { invoke, workerStarts, releaseFailure, releaseWithArtifacts, receiptValues, get released() { return released; } };
}
