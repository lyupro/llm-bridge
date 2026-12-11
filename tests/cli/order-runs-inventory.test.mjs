/** Verifies package projection of the installed home's order filter under OW-098 D13. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadHomeRunRows } from '../../cli/home-run-rows.mjs';
import { listProjectOrderRuns, listProjectRuns } from '../../cli/runs-inventory.mjs';
import * as runRows from '../../src/home/lib/meta/run-rows.mjs';
import { makeHomeImage } from '../home-image.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const orderId = 'OW-098';

function makeRun(projectDir, run, status, payload) {
  const dir = path.join(projectDir, run);
  fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status), 'utf8');
  fs.writeFileSync(path.join(dir, 'artifacts', 'payload.txt'), payload, 'utf8');
  return dir;
}

function fixture(t) {
  const root = makeTempTree('order-runs-inventory-');
  t.after(() => removeTempTree(root));
  const projectDir = path.join(root, 'project');
  const matching = makeRun(projectDir, 'a-matching', { order_id: orderId }, 'match');
  const foreign = makeRun(projectDir, 'b-foreign', { order_id: 'OW-099' }, 'foreign payload');
  const unknown = makeRun(projectDir, 'c-unknown', {}, 'unknown');
  return { root, projectDir, matching, foreign, unknown };
}

test('projects and measures matching and unknown rows from the installed judge', async (t) => {
  const { root, projectDir, matching, foreign, unknown } = fixture(t);
  const home = await makeHomeImage(t);
  const { judge } = await loadHomeRunRows('projects', { homeRoot: home });
  const stat = t.mock.method(fs, 'lstatSync');
  const readDir = t.mock.method(fs, 'readdirSync');

  const rows = listProjectOrderRuns(path.relative(process.cwd(), root), 'project', orderId, judge);

  assert.deepEqual(rows.map(({ run, path: runPath, order_id, size }) => [run, runPath, order_id, size]), [
    ['a-matching', matching, orderId, Buffer.byteLength(JSON.stringify({ order_id: orderId }) + 'match')],
    ['c-unknown', unknown, null, Buffer.byteLength('{}unknown')],
  ]);
  for (const row of rows) assert.deepEqual(Object.keys(row), runRows.RUN_ROW_KEYS);

  const measuredPaths = stat.mock.calls.map(({ arguments: [target] }) => path.resolve(target));
  const listedPaths = readDir.mock.calls.map(({ arguments: [target] }) => path.resolve(target));
  const isForeignPath = (target) => {
    const relative = path.relative(foreign, target);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
  };
  assert.ok(measuredPaths.includes(path.join(matching, 'artifacts', 'payload.txt')));
  assert.equal(listedPaths.some(isForeignPath), false, 'readdirSync must skip the foreign run');
  // OW-098 D35: membership checks the published settlement first, so that one probe is the only foreign lstat.
  const foreignSettlement = path.join(foreign, 'settlement.json');
  assert.equal(measuredPaths.some((target) => isForeignPath(target) && target !== foreignSettlement), false,
    'lstatSync must skip the foreign run beyond its settlement probe');
  assert.equal(listedPaths.filter((target) => target === projectDir).length, 1);
});

test('preserves an appended public key from the judge', (t) => {
  const { root } = fixture(t);
  const judge = {
    RUN_ROW_KEYS: [...runRows.RUN_ROW_KEYS, 'future'],
    projectOrderRunRows: (dir, id) => runRows.projectOrderRunRows(dir, id)
      .map((row) => ({ ...row, future: row.run })),
  };

  const rows = listProjectOrderRuns(root, 'project', orderId, judge);

  assert.deepEqual(rows.map(({ future }) => future), ['a-matching', 'c-unknown']);
  for (const row of rows) assert.deepEqual(Object.keys(row), judge.RUN_ROW_KEYS);
});

test('returns null for an unknown project without calling the judge', (t) => {
  const { root } = fixture(t);
  const judge = { ...runRows, projectOrderRunRows: () => assert.fail('Unknown project reached the judge') };

  assert.equal(listProjectOrderRuns(root, 'missing', orderId, judge), null);
});

test('requires the order filter and directs the operator to update', (t) => {
  const { root } = fixture(t);
  const { projectRunRows, RUN_ROW_KEYS } = runRows;

  assert.throws(() => listProjectOrderRuns(root, 'project', orderId, { projectRunRows, RUN_ROW_KEYS }), {
    name: 'TypeError',
    message: /installed home lacks the order filter.*llm-bridge update/i,
  });
});

test('propagates the exact error thrown by the home order filter', (t) => {
  const { root } = fixture(t);
  const failure = new Error('Cannot list project directory');
  const judge = { ...runRows, projectOrderRunRows() { throw failure; } };

  assert.throws(() => listProjectOrderRuns(root, 'project', orderId, judge), (error) => error === failure);
});

const unavailableFilters = [
  ['does not publish the capability', 'export const RUN_ROWS_ORDER_FILTER', 'const RUN_ROWS_ORDER_FILTER'],
  ['does not export the function', 'export function projectOrderRunRows', 'function projectOrderRunRows'],
  ['publishes capability version 2', 'RUN_ROWS_ORDER_FILTER = 1', 'RUN_ROWS_ORDER_FILTER = 2'],
  ['exports a non-function', 'export function projectOrderRunRows',
    'export const projectOrderRunRows = null;\nfunction unusedOrderFilter'],
];

for (const [description, original, replacement] of unavailableFilters) {
  test(`keeps the unfiltered output when the installed home ${description}`, async (t) => {
    const { root } = fixture(t);
    const home = await makeHomeImage(t);
    const modulePath = path.join(home, 'lib', 'meta', 'run-rows.mjs');
    const source = fs.readFileSync(modulePath, 'utf8');
    assert.ok(source.includes(original));
    fs.writeFileSync(modulePath, source.replace(original, replacement), 'utf8');

    const { judge } = await loadHomeRunRows('projects', { homeRoot: home });

    assert.equal(judge.projectOrderRunRows, null);
    assert.equal(
      JSON.stringify(listProjectRuns(root, 'project', judge)),
      JSON.stringify(listProjectRuns(root, 'project', runRows)),
    );
  });
}
