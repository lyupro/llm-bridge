/** Checks that the real projects and prune commands obey the installed run-row judge under OW-098 D4. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TRANSPORT_FILES } from '../../src/home/lib/retention.mjs';
import { makeHomeImage } from '../home-image.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const BIN = fileURLToPath(new URL('../../bin/llm-bridge.mjs', import.meta.url));
const PROJECT = 'alpha';
const RUN = '2026-07-01_090000_done';
const UPDATE = /Run llm-bridge update\.$/;
const TRANSPORT_CONTENT = 'archived transport\n';

async function makeFixture(t) {
  const home = await makeHomeImage(t);
  const runsRoot = makeTempTree('run-judge-runs-');
  const runDir = path.join(runsRoot, PROJECT, RUN);
  const transports = TRANSPORT_FILES.map((name) => path.join(runDir, name));
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(path.join(runDir, 'status.json'), JSON.stringify({ state: 'finished', pid: 2147483647 }), 'utf8');
  await fs.writeFile(path.join(runDir, 'meta.json'), JSON.stringify({ status: 'OK' }), 'utf8');
  await Promise.all(transports.map((file) => fs.writeFile(file, TRANSPORT_CONTENT, 'utf8')));

  const profile = makeAccountProfile();
  function cli(expectedStatus, ...args) {
    const result = spawnSync(process.execPath, isolatedNodeArgs(profile, [BIN, ...args]), {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: runsRoot },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expectedStatus, `${args.join(' ')}\n${result.stderr}${result.stdout}`);
    return result;
  }

  return { cli, judge: path.join(home, 'lib', 'meta', 'run-rows.mjs'), transports };
}

async function replaceProjector(judge, body) {
  await fs.copyFile(judge, path.join(path.dirname(judge), 'run-rows-original.mjs'));
  await fs.writeFile(judge, `
import { projectRunRows as original } from './run-rows-original.mjs';
export * from './run-rows-original.mjs';
export function projectRunRows(...args) {
  ${body}
}
`, 'utf8');
}

async function assertTransportIntact(transports) {
  for (const file of transports) {
    assert.equal(await fs.readFile(file, 'utf8'), TRANSPORT_CONTENT, file);
  }
}

function assertUpdateDiagnostic({ stderr, stdout }) {
  const diagnostic = (stderr + stdout).trim();
  assert.match(diagnostic, UPDATE);
  assert.doesNotMatch(diagnostic, /[\r\n]/);
}

test('projects and prune follow the installed judge when it disagrees with the clone', async (t) => {
  const { cli, judge, transports } = await makeFixture(t);

  const baseline = JSON.parse(cli(0, 'projects', PROJECT, '--json').stdout);
  assert.equal(baseline.length, 1, JSON.stringify(baseline));
  assert.equal(baseline[0].run, RUN);
  assert.equal(baseline[0].verdict, 'OK');
  assert.equal(Object.hasOwn(baseline[0], 'keep'), false);

  const plan = JSON.parse(cli(0, 'prune', PROJECT, '--json').stdout);
  assert.equal(plan.status, 'plan');
  assert.deepEqual(plan.actions.flatMap(({ targets }) => targets).sort(), [...transports].sort());
  await assertTransportIntact(transports);

  await replaceProjector(judge, "return original(...args).map((row) => ({ ...row, verdict: 'home-judged', keep: true }));");

  const judged = JSON.parse(cli(0, 'projects', PROJECT, '--json').stdout);
  assert.deepEqual(judged.map(({ run, verdict }) => ({ run, verdict })), [{ run: RUN, verdict: 'home-judged' }]);

  const protectedPlan = JSON.parse(cli(0, 'prune', PROJECT, '--json').stdout);
  assert.equal(protectedPlan.status, 'plan');
  assert.deepEqual(protectedPlan.actions, []);

  const refused = JSON.parse(cli(1, 'prune', PROJECT, RUN, '--json').stdout);
  assert.deepEqual(Object.keys(refused).sort(), ['error', 'status']);
  assert.equal(refused.status, 'error');
  assert.match(refused.error, /may still be alive/);
  await assertTransportIntact(transports);
});

test('projects and prune refuse an old home before outputting rows or a plan', async (t) => {
  const { cli, judge, transports } = await makeFixture(t);
  await fs.unlink(judge);

  assertUpdateDiagnostic(cli(1, 'projects', PROJECT, '--json'));
  const refusal = JSON.parse(cli(1, 'prune', PROJECT, '--json').stdout);
  assert.deepEqual(Object.keys(refusal).sort(), ['error', 'status']);
  assert.equal(refusal.status, 'error');
  assert.match(refusal.error, UPDATE);
  assertUpdateDiagnostic(cli(1, 'prune', PROJECT, '-f'));
  await assertTransportIntact(transports);
});

test('projects refuses a judge that drops an inventoried run', async (t) => {
  const { cli, judge } = await makeFixture(t);
  await replaceProjector(judge, 'return [];');

  assertUpdateDiagnostic(cli(1, 'projects', PROJECT, '--json'));
});

test('a protocol 2 home without the prune snapshot still serves projects', async (t) => {
  const { cli, judge, transports } = await makeFixture(t);
  await fs.copyFile(judge, path.join(path.dirname(judge), 'run-rows-original.mjs'));
  await fs.writeFile(judge, `
export { RUN_ROWS_PROTOCOL, RUN_ROW_KEYS, projectRunRows } from './run-rows-original.mjs';
`, 'utf8');

  assert.equal(JSON.parse(cli(0, 'projects', PROJECT, '--json').stdout)[0].run, RUN);
  const { error, status } = JSON.parse(cli(1, 'prune', PROJECT, RUN, '--json').stdout);
  assert.equal(status, 'error');
  assert.equal(error, `llm-bridge prune: cannot load the run-row judge in ${path.resolve(judge, '../../..')}. `
    + 'The run-row judge lacks the prune snapshot capability. Run llm-bridge update.');
  await assertTransportIntact(transports);
});
