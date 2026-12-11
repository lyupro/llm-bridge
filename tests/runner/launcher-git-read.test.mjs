/** D32 requires the launcher to publish the binding before handing off to the worker. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';

const LAUNCHER = new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url).href;
const RECORD = 'git-evidence-binding.json';
const REVIEW_UPSTREAM = 'https://review.example.test/backend';

function launch(agent, { missingHome = false } = {}) {
  const root = makeTempTree('launcher-git-read-');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(repo);
  fs.mkdirSync(home);
  if (agent === 'codex-review') {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ reviewUpstream: REVIEW_UPSTREAM }), 'utf8');
  }
  const init = spawnSync('git', ['init', '--quiet'], { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(init.status, 0, init.stderr || init.error?.message);
  fs.writeFileSync(path.join(repo, 'source.mjs'), 'export default 1;\n', 'utf8');
  const { argv } = orderInvocation({
    agent, order: { repository: repo, 'order id': 'launcher-git-read-fixture' },
    task: 'Review source.mjs.\n\n## Questions\n- What does source.mjs export?\n', dir: root,
  });
  const source = `
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
${launcherProcessMocks({ worker: missingHome ? 'forbidden' : 'spawn', probe: 'marker' })}
// Let the launcher load the installed D50 setting before simulating a lost binding home.
if (${missingHome}) {
  const log = console.log;
  console.log = (line) => {
    if (line.startsWith('RUN=')) {
      fs.renameSync(${JSON.stringify(home)}, ${JSON.stringify(path.join(root, 'lost-home'))});
    }
    log(line);
  };
}
syncBuiltinESMExports();
const { launcher } = await import(${JSON.stringify(LAUNCHER)});
try { process.exitCode = await launcher(${JSON.stringify(argv)}); }
catch (error) {
  if (typeof error?.exitCode !== 'number') throw error;
  process.exitCode = error.exitCode;
}
`;
  // raw argv: isolate the launcher with a fake Codex probe and worker spawn.
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: repo, encoding: 'utf8', timeout: 10_000, windowsHide: true,
    env: { ...process.env, LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: path.join(root, 'runs') },
  });
}

function runFrom(output, exitCode) {
  assert.equal(output.status, exitCode, output.stderr || output.stdout || output.error?.message);
  const line = output.stdout.split(/\r?\n/).find((part) => part.startsWith('RUN='));
  assert.ok(line, output.stdout);
  return line.slice(4).split(' order-id=')[0];
}

test('review orders the worker with the digest of the published Git-read binding', () => {
  const dir = runFrom(launch('codex-review'), 0);
  const recordFile = path.join(dir, RECORD);
  const bytes = fs.readFileSync(recordFile);
  const worker = readJsonFileSync(path.join(dir, 'worker.json'));
  assert.equal(worker.review_upstream, REVIEW_UPSTREAM);
  assert.equal(worker.git_read.record_file, recordFile);
  assert.equal(worker.git_read.digest, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(worker.git_read.delivery.enabled, false);
});

test('scout has a null Git-read order and publishes no binding', () => {
  const dir = runFrom(launch('codex-scout'), 0);
  const worker = readJsonFileSync(path.join(dir, 'worker.json'));
  assert.equal(worker.git_read, null);
  assert.equal(fs.existsSync(path.join(dir, RECORD)), false);
});

test('a publication failure leaves a readable runner fault before spawning the worker', () => {
  const output = launch('codex-review', { missingHome: true });
  const dir = runFrom(output, 1);
  assert.match(output.stdout, /git-read binding could not be published: Git-read binding home does not exist:/);
  assert.ok(output.stdout.includes(orderDiagnosticMessage('codex-not-started')));
  assert.ok(output.stdout.includes(orderDiagnosticMessage('next-action', { variant: 'runner-fault' })));
  assert.equal(fs.existsSync(path.join(dir, 'worker.json')), false);
  assert.equal(fs.existsSync(path.join(dir, RECORD)), false);
});
