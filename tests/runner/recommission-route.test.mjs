/** OW-098 D14: all dead ends share one recommission route through the public runner. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { validScope } from '../meta/advisor-fixtures.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { receiptRunId } from '../../src/home/lib/run-receipts.mjs';
import { resolveProjectRunsDir } from '../../src/home/lib/runner/project-dir.mjs';
import { RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { taskFingerprint } from '../../src/home/lib/write-meta.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';

const RUN_CODEX = new URL('../../src/home/lib/run-codex.mjs', import.meta.url).href;
const SLUG = 'recommission-route';
const FIRST = '2026-11-22_142300_first';
const LAST = '2026-11-22_142700_last';
const BUILD_TASK = 'Finish the ordered work in src/existing.mjs.';
const SCOPE_TASK = '## Options\n- keep: Keep the boundary.\n- split: Split the boundary.\n\n## Paths\n- src/existing.mjs';
const ADVISE_TASK = `Evaluate the options from the approved scope.\n\n${SCOPE_TASK}`;

function writeJson(dir, name, value) {
  fs.writeFileSync(path.join(dir, name), `${JSON.stringify(value)}\n`, 'utf8');
}

function finish(dir, status, verdict) {
  writeJson(dir, 'status.json', { ...status, state: 'finished' });
  writeJson(dir, 'meta.json', { agent: status.agent, phase: status.phase, status: verdict });
  fs.writeFileSync(path.join(dir, 'reply.txt'), `${verdict} — saved result\n`, 'utf8');
  if (status.phase === 'scope' && verdict === 'OK') writeJson(dir, 'result.json', validScope());
}

function fixture(t, agent = 'codex-build') {
  const root = makeTempTree('recommission-route-');
  const profile = makeAccountProfile();
  t.after(() => removeTempTree(root));
  const repo = path.join(root, 'repo');
  const runsRoot = path.join(root, 'runs');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'existing.mjs'), 'export default 1;\n', 'utf8');
  const project = resolveProjectRunsDir(runsRoot, repo).dir;

  function prior(run, verdict, { phase = 'default', task = BUILD_TASK, ...provenance } = {}) {
    const dir = path.join(project, run);
    fs.mkdirSync(dir, { recursive: true });
    const started_at = run === FIRST ? '2026-11-22T14:23:00Z' : '2026-11-22T14:27:00Z';
    finish(dir, {
      order_id: 'old', repo, slug: SLUG, agent, phase, started_at,
      task_hash: taskFingerprint(task), ...provenance,
    }, verdict);
  }

  function call(orderId, kind, run, { phase, task = BUILD_TASK } = {}) {
    const fields = agent === 'codex-build' ? { scope: 'src/existing.mjs' } : { phase };
    return orderInvocation({
      agent, order: { repository: repo, slug: SLUG, 'order id': orderId, ...fields },
      advice: agent === 'codex-build' ? 'test-only' : undefined,
      grant: { kind, run, reason: 'Finish the ordered work' }, task, dir: root,
    }).argv;
  }

  function invoke(argv, forbidStart) {
    const script = [
      "import childProcess from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      launcherProcessMocks({ worker: forbidStart ? 'forbidden' : 'spawn', probe: forbidStart ? 'forbidden' : 'marker' }),
      'syncBuiltinESMExports();',
      `const { runCodexCommand } = await import(${JSON.stringify(RUN_CODEX)});`,
      'const code = await runCodexCommand(process.argv.slice(1));',
      'if (code !== undefined) process.exitCode = code;',
    ].join('\n');
    const result = spawnSync(process.execPath, isolatedNodeArgs(profile, ['--input-type=module', '-e', script, '--', ...argv]), {
      cwd: repo, env: { ...process.env, LLM_BRIDGE_RUNS_ROOT: runsRoot }, encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }

  function folders() {
    return fs.readdirSync(project, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  }

  function refuses(argv, action, reason) {
    const before = folders();
    const result = invoke(argv, true);
    assert.notEqual(result.status, 0, result.stdout);
    assert.deepEqual(folders(), before);
    assert.doesNotMatch(result.stdout, /^(?:ATTACH=|STARTED )/m);
    assert.match(result.stderr, reason);
    assert.deepEqual(result.stderr.split(/\r?\n/).filter((line) => line.startsWith('Action:')), [
      orderDiagnosticMessage('next-action', { variant: action }),
    ], result.stderr);
  }

  function starts(argv, expected) {
    const before = folders();
    const result = invoke(argv, false);
    assert.equal(result.status, 0, result.stderr);
    const after = folders();
    const [run, ...extra] = after.filter((name) => !before.includes(name));
    assert.ok(run, result.stdout);
    assert.deepEqual(extra, []);
    assert.deepEqual(after, [...before, run].sort());
    const dir = path.join(project, run);
    const lines = result.stdout.split(/\r?\n/);
    const { runId } = JSON.parse(fs.readFileSync(path.join(dir, RUN_ID_FILE), 'utf8'));
    const line = lines.find((part) => part.startsWith('RUN='));
    assert.equal(line, `RUN=${dir} order-id=${expected.order_id} run-id=${runId}`, result.stdout);
    assert.equal(receiptRunId(line), runId);
    assert.equal(lines.filter((line) => line.startsWith('STARTED ')).length, 1, result.stdout);
    const status = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    for (const [key, value] of Object.entries(expected)) assert.equal(status[key], value, key);
    return { run, dir, status };
  }

  function attaches(argv, dir) {
    const before = folders();
    const result = invoke(argv, true);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`ATTACH=${dir} order-id=new`), result.stdout);
    const line = result.stdout.split(/\r?\n/).find((part) => part.startsWith(`ATTACH=${dir} order-id=new `));
    const { runId } = JSON.parse(fs.readFileSync(path.join(dir, RUN_ID_FILE), 'utf8'));
    assert.equal(receiptRunId(line), runId);
    assert.doesNotMatch(result.stdout, /^STARTED /m);
    assert.deepEqual(folders(), before);
  }

  return { prior, call, refuses, starts, attaches };
}

const deadEnds = [
  { name: 'spent continuation', first: 'OK', last: 'OK', provenance: { continued_from: FIRST },
    grants: ['continue'], action: 'grant-decision', reason: /already spent its allowed continuation/ },
  { name: 'second CAPACITY', first: 'CAPACITY', last: 'CAPACITY', provenance: { retry_of: FIRST },
    grants: ['retry'], action: 'grant-decision', reason: /both stopped by an overloaded model/u },
  { name: 'LIMIT', last: 'LIMIT', grants: ['continue', 'retry'], action: 'limit',
    reason: /ended LIMIT.*was handed off/, checkChangedTask: true },
  { name: 'UNAVAILABLE', last: 'UNAVAILABLE', grants: ['continue', 'retry'], action: 'unavailable',
    reason: /ended UNAVAILABLE.*was handed off/, checkChangedTask: true },
];

for (const { name, first, last, provenance, grants, action, reason, checkChangedTask } of deadEnds) {
  test(`${name}: recommission starts once under a new order and then attaches`, (t) => {
    const { prior, call, refuses, starts, attaches } = fixture(t);
    if (first) prior(FIRST, first);
    prior(LAST, last, provenance);

    for (const kind of grants) refuses(call('old', kind, LAST), action, reason);
    if (checkChangedTask) {
      refuses(call('changed', 'continue', LAST, { task: 'Do different work.' }),
        'grant-decision', /identical task of order/);
    }

    const argv = call('new', 'continue', LAST);
    const { dir, status } = starts(argv, { order_id: 'new', continued_from: LAST });
    finish(dir, status, 'OK');
    attaches(argv, dir);
  });
}

test('advisor: a LIMIT advise requires a new scope before advice can start again', (t) => {
  const { prior, call, refuses, starts, attaches } = fixture(t, 'codex-advisor');
  const scope = { phase: 'scope', task: SCOPE_TASK };
  const advise = { phase: 'advise', task: ADVISE_TASK };
  prior(FIRST, 'OK', scope);
  prior(LAST, 'LIMIT', { ...advise, continued_from: FIRST });

  refuses(call('new', 'continue', LAST, advise), 'grant-decision', /phase must be 'scope'.*status must be 'OK'/);
  const argv = call('new', 'continue', LAST, scope);
  const { run, dir, status } = starts(argv, { order_id: 'new', continued_from: LAST, phase: 'scope' });
  finish(dir, status, 'OK');
  attaches(argv, dir);
  starts(call('new', 'continue', run, advise), { order_id: 'new', continued_from: run, phase: 'advise' });
});

for (const verdict of ['CAPACITY', 'FAIL']) {
  test(`first ${verdict}: the same order still admits a retry`, (t) => {
    const { prior, call, starts } = fixture(t);
    prior(FIRST, verdict);
    starts(call('old', 'retry', FIRST), { order_id: 'old', retry_of: FIRST });
  });
}
