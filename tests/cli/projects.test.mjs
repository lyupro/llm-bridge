/** Verifies projects command levels, JSON output, refusal, and table rendering. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projects } from '../../cli/projects.mjs';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import * as runRows from '../../src/home/lib/meta/run-rows.mjs';
import { STOP_COMMAND_TEMPLATE } from '../../src/home/lib/stop-contract.mjs';
import { makeHomeImage } from '../home-image.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const BIN = fileURLToPath(new URL('../../bin/llm-bridge.mjs', import.meta.url));
const SAMPLE_RUN = '2026-08-06_090000_sample';
const ORDER_ARGS = ['sample', '--json', '--order', 'OW-098'];

function fixture(t) {
  const root = makeTempTree('projects-command-');
  const project = path.join(root, 'sample');
  const run = path.join(project, SAMPLE_RUN);
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'meta.json'), JSON.stringify({
    agent: 'sample-agent',
    status: 'PASS',
    tokens: 21,
    finished_at: '2026-08-06T09:00:00.000Z',
  }));
  t.after(() => removeTempTree(root));
  return root;
}

function writeStatus(root, run, statusText) {
  const dir = path.join(root, 'sample', run);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'status.json'), statusText, 'utf8');
}

test('projects without a name renders a project summary table', async (t) => {
  const root = fixture(t);

  const result = await projects([], { runsRootPath: root, terminalWidth: 120, judge: runRows });

  assert.equal(result.exitCode, 0);
  assert.match(result.output, /^project\s+runs\s+size\s+total tokens\s+live now\s+last run/);
  // Bytes and ISO milliseconds are what the inventory holds, not what it prints.
  assert.match(result.output, /\d+(\.\d)? (B|KB|MB|GB)/);
  assert.match(result.output, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}(\s|$)/);
  assert.match(result.output, /sample/);
  assert.match(result.output, /21/);
});

test('a project name renders its run rows', async (t) => {
  const root = fixture(t);

  const result = await projects(['sample'], { runsRootPath: root, terminalWidth: 120, judge: runRows });

  assert.equal(result.exitCode, 0);
  assert.match(result.output, /^run\s+agent\s+verdict\s+tokens\s+size/);
  assert.match(result.output, /sample-agent/);
  assert.match(result.output, /PASS/);
});

// A narrow terminal printed `running` as `…nning`, which reads as a damaged run rather than one
// still in flight. Long names are what a narrow table shortens; a verdict is one whole word.
test('a narrow table shortens the run name, never the verdict', async (t) => {
  const root = makeTempTree('projects-narrow-');
  const run = path.join(root, 'sample', '2026-08-06_090000_a-deliberately-long-run-name');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'meta.json'), JSON.stringify({
    agent: 'codex-build',
    status: 'running',
    tokens: 21,
  }));
  t.after(() => removeTempTree(root));

  const result = await projects(['sample'], { runsRootPath: root, terminalWidth: 40, judge: runRows });

  assert.match(result.output, /\brunning\b/);
  assert.doesNotMatch(result.output, /…\w*nning/);
  assert.match(result.output, /…/, 'the run name is what a narrow table gives up');
});

// A folder name is written in local time, `finished_at` in UTC, and each used to reach the column
// through its own branch: the 2026-08-07 live check (Plan_17-1 §1) read a run whose folder says
// 14:42 as `12:46`, which is the machine's zone offset wearing the face of a different run. One
// moment, two shapes, one column — the printed strings have to agree, on any machine.
test('a UTC stamp and a folder name of the same moment print alike', async (t) => {
  const root = makeTempTree('projects-clock-');
  const iso = '2026-08-06T09:00:00.000Z';
  const at = new Date(iso);
  const pad = (value) => String(value).padStart(2, '0');
  const day = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  const folder = `${day}_${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}_run`;

  const stamped = path.join(root, 'stamped', folder);
  fs.mkdirSync(stamped, { recursive: true });
  fs.writeFileSync(path.join(stamped, 'meta.json'), JSON.stringify({
    agent: 'codex-build',
    status: 'OK',
    tokens: 1,
    finished_at: iso,
  }));
  // No artifacts at all, so this project's timestamp can only come from the folder name.
  fs.mkdirSync(path.join(root, 'bare', folder), { recursive: true });
  t.after(() => removeTempTree(root));

  const { output } = await projects([], { runsRootPath: root, terminalWidth: 120, judge: runRows });
  const stamps = [...output.matchAll(/(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/g)].map(([, stamp]) => stamp);

  assert.equal(stamps.length, 2, 'both projects must show a last run');
  assert.equal(stamps[0], stamps[1], 'the same moment must not print as two different times');
  assert.equal(stamps[0], `${day} ${pad(at.getHours())}:${pad(at.getMinutes())}`,
    'the column shows local time, the clock the folder names are written in');
});

test('--json emits the same project row shape as the inventory', async (t) => {
  const root = fixture(t);

  const result = await projects(['--json'], { runsRootPath: root, judge: runRows });
  const rows = JSON.parse(result.output);

  assert.equal(result.exitCode, 0);
  assert.deepEqual(Object.keys(rows[0]), [
    'project', 'runs', 'size', 'totalTokens', 'liveNow', 'lastRun',
  ]);
  assert.equal(rows[0].project, 'sample');
  assert.equal(rows[0].totalTokens, 21);
});

test('--json keeps order_id and phase in a project’s run rows', async (t) => {
  const root = fixture(t);
  const result = await projects(['sample', '--json'], { runsRootPath: root, judge: runRows });

  assert.equal(result.exitCode, 0);
  const rows = JSON.parse(result.output);
  assert.equal(rows.length, 1);
  assert.ok(Object.hasOwn(rows[0], 'order_id'));
  assert.ok(Object.hasOwn(rows[0], 'phase'));
});

test('projects reports the confirmed working-run count beside human tables', async (t) => {
  const root = fixture(t);
  const run = path.join(root, 'sample', '2026-08-10_090000_active');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'status.json'), `${JSON.stringify({
    state: 'running',
    pid: process.pid,
    agent: 'codex-build',
    slug: 'active',
    repo: process.cwd(),
  })}\n`);
  fs.writeFileSync(path.join(run, HEARTBEAT_FILE), 'progress\n');

  const result = await projects([], { runsRootPath: root, terminalWidth: 120, judge: runRows });

  assert.equal(result.exitCode, 0);
  assert.ok(result.output.includes(`1 run working right now; stop with ${STOP_COMMAND_TEMPLATE}`));
});

test('projects refuses unknown options with command help', async () => {
  const result = await projects(['--bogus'], { judge: runRows });

  assert.equal(result.exitCode, 2);
  assert.equal(result.output, 'llm-bridge projects: unknown option "--bogus"\nRun llm-bridge projects -h for usage.');
});

test('projects refuses extra project names with command help', async () => {
  const result = await projects(['a', 'b'], { judge: runRows });

  assert.equal(result.exitCode, 2);
  assert.equal(result.output, 'llm-bridge projects accepts at most one project name.\nRun llm-bridge projects -h for usage.');
});

test('unknown project names are refused with a non-zero exit code', async (t) => {
  const root = fixture(t);

  const result = await projects(['missing'], { runsRootPath: root, judge: runRows });

  assert.equal(result.exitCode, 1);
  assert.match(result.output, /unknown project "missing"/);
  assert.doesNotMatch(result.output, /-h for usage/);
});

test('projects reports a row and folder mismatch without printing JSON', async (t) => {
  const root = fixture(t);
  const judge = { ...runRows, projectRunRows: () => [] };
  const result = await projects(['sample', '--json'], { runsRootPath: root, judge });

  assert.deepEqual(result, {
    exitCode: 1,
    output: 'Project "sample" has 1 run folders and 0 judge rows with mismatched names. Run llm-bridge update.',
  });
});

test('projects prints an inventory exception on one line', async (t) => {
  const root = fixture(t);
  const judge = { ...runRows, projectRunRows() { throw new Error('Inventory\r\nfailed'); } };
  const result = await projects(['--json'], { runsRootPath: root, judge });

  assert.deepEqual(result, { exitCode: 1, output: 'Inventory failed' });
});

const invalidOrderArgs = [
  ['missing value', ['sample', '--json', '--order'], /--order requires a non-blank value/],
  ['empty value', ['sample', '--json', '--order', ''], /--order requires a non-blank value/],
  ['whitespace-only value', ['sample', '--json', '--order', ' \t '], /--order requires a non-blank value/],
  ['option-like value', ['sample', '--order', '--json'], /does not start with "-"/],
  ['duplicate flag with the same value', [...ORDER_ARGS, '--order', 'OW-098'], /--order may only be given once/],
  ['no project', ['--json', '--order', 'OW-098'], /--order requires a project name/],
  ['no --json', ['sample', '--order', 'OW-098'], /--order requires --json/],
  ['equals spelling', ['sample', '--json', '--order=x'], /unknown option "--order=x"/],
];

for (const [description, args, diagnostic] of invalidOrderArgs) {
  test(`projects rejects --order with ${description}`, async () => {
    const result = await projects(args, { judge: runRows });

    assert.equal(result.exitCode, 2);
    assert.match(result.output, diagnostic);
    assert.match(result.output, /\nRun llm-bridge projects -h for usage\.$/);
  });
}

test('projects requires the --order spelling and refuses the retired flag as unknown', async () => {
  const retiredFlag = ['--order', 'id'].join('-');
  const result = await projects(['sample', '--json', retiredFlag, 'OW-098'], { judge: runRows });

  assert.equal(result.exitCode, 2);
  assert.equal(result.output, `llm-bridge projects: unknown option "${retiredFlag}"\nRun llm-bridge projects -h for usage.`);
});

test('--order passes the ID verbatim and lists all matches and unknowns in folder order', async (t) => {
  const root = fixture(t);
  writeStatus(root, 'd-retry', '{"order_id":"OW-098"}');
  writeStatus(root, 'c-broken', '{');
  writeStatus(root, 'b-foreign', '{"order_id":"ow-098"}');
  writeStatus(root, 'a-match', '{"order_id":"OW-098"}');
  const projectOrderRunRows = t.mock.fn(runRows.projectOrderRunRows);
  const judge = {
    ...runRows,
    projectRunRows: () => assert.fail('Filtered lookup called the unfiltered judge'),
    projectOrderRunRows,
  };
  const id = ' OW-098 ';

  const result = await projects(['sample', '--order', id, '--json'], { runsRootPath: root, judge });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(projectOrderRunRows.mock.calls.map((call) => call.arguments), [
    [path.join(root, 'sample'), id, { displayOnly: true }],
  ]);
  const rows = JSON.parse(result.output);
  assert.deepEqual(rows.map(({ run, order_id }) => [run, order_id]), [
    [SAMPLE_RUN, null], ['a-match', 'OW-098'], ['c-broken', null], ['d-retry', 'OW-098'],
  ]);
  for (const row of rows) assert.deepEqual(Object.keys(row), runRows.RUN_ROW_KEYS);
});

// OW-098 D13 keeps unknown membership visible to a caller that reads only stdout.
test('--order prints an unknown row to stdout when there are no matches', async (t) => {
  const root = fixture(t);
  const home = await makeHomeImage(t);
  const result = spawnSync(process.execPath, isolatedNodeArgs(makeAccountProfile(), [BIN, 'projects', ...ORDER_ARGS]), {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: root },
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  const rows = JSON.parse(result.stdout);
  assert.deepEqual(rows.map(({ run, order_id }) => [run, order_id]), [[SAMPLE_RUN, null]]);
});

test('--order prints an empty array when every folder has a readable foreign ID', async (t) => {
  const root = fixture(t);
  writeStatus(root, SAMPLE_RUN, '{"order_id":"OW-099"}');

  const result = await projects(ORDER_ARGS, { runsRootPath: root, judge: runRows });

  assert.deepEqual(result, { exitCode: 0, output: '[]' });
});

test('--order requires an updated home while both unfiltered JSON outputs stay exact', async (t) => {
  const root = fixture(t);
  const judge = { ...runRows, projectOrderRunRows: null };
  const options = { runsRootPath: root, judge };

  const filtered = await projects(ORDER_ARGS, options);
  assert.equal(filtered.exitCode, 1);
  assert.match(filtered.output, /llm-bridge update/);
  assert.throws(() => JSON.parse(filtered.output), SyntaxError);

  const runPath = JSON.stringify(path.join(root, 'sample', SAMPLE_RUN));
  assert.deepEqual(await projects(['sample', '--json'], options), {
    exitCode: 0,
    output: `[
  {
    "run": "${SAMPLE_RUN}",
    "path": ${runPath},
    "agent": "sample-agent",
    "verdict": "PASS",
    "tokens": 21,
    "size": 93,
    "live": false,
    "order_id": null,
    "phase": null,
    "schema": 1,
    "runId": "legacy-v1-e6c0265e174181a4c84c1ddd96d91d1f19033da58240a828c154b2a8215a6cbb",
    "orderId": null,
    "lifecycle": "indeterminate",
    "outcome": null,
    "outcomeReason": "absent",
    "endCause": null,
    "repositoryIdentity": {
      "version": null,
      "gitCommonDir": null,
      "rootCommits": null,
      "reason": "undetermined"
    }
  }
]`,
  });
  assert.deepEqual(await projects(['--json'], options), {
    exitCode: 0,
    output: `[
  {
    "project": "sample",
    "runs": 1,
    "size": 93,
    "totalTokens": 21,
    "liveNow": 0,
    "lastRun": "2026-08-06T09:00:00.000Z"
  }
]`,
  });
});

test('--order prints a home exception on one line without a JSON array', async (t) => {
  const root = fixture(t);
  const judge = {
    ...runRows,
    projectOrderRunRows() { throw new Error('Cannot list\r\nproject directory'); },
  };

  const result = await projects(ORDER_ARGS, { runsRootPath: root, judge });

  assert.deepEqual(result, { exitCode: 1, output: 'Cannot list project directory' });
  assert.throws(() => JSON.parse(result.output), SyntaxError);
});

test('--order preserves the unknown project diagnostic', async (t) => {
  const root = fixture(t);
  const result = await projects(['missing', ...ORDER_ARGS.slice(1)], { runsRootPath: root, judge: runRows });

  assert.deepEqual(result, { exitCode: 1, output: 'llm-bridge projects: unknown project "missing"' });
});
