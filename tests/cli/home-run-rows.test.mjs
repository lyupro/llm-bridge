/** Verifies the installed run-row judge is required by projects under OW-098 D4. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadHomeRunRows } from '../../cli/home-run-rows.mjs';
import { projects } from '../../cli/projects.mjs';
import * as runRows from '../../src/home/lib/meta/run-rows.mjs';
import { makeHomeImage } from '../home-image.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const BIN = fileURLToPath(new URL('../../bin/llm-bridge.mjs', import.meta.url));
const judgePath = (home) => path.join(home, 'lib', 'meta', 'run-rows.mjs');

test('loads the judge from the installed home image', async (t) => {
  const home = await makeHomeImage(t);
  const { judge, root } = await loadHomeRunRows('projects', { homeRoot: home });

  assert.equal(root, home);
  assert.deepEqual(judge.RUN_ROW_KEYS, runRows.RUN_ROW_KEYS);
  assert.equal(typeof judge.projectRunRows, 'function');
  assert.notEqual(judge.projectRunRows, runRows.projectRunRows);
});

const judgeWithKeys = (keys) => `export const RUN_ROWS_PROTOCOL = 2, RUN_ROW_KEYS = ${JSON.stringify(keys)};
    export function projectRunRows() {}`;
const { RUN_ROW_KEYS: keys } = runRows;
const invalidPrefix = /^RUN_ROW_KEYS must start with the required keys in order$/;

const brokenJudges = [
  ['is missing', null, /Cannot find module .*run-rows\.mjs/],
  ['uses protocol 1', 'export const RUN_ROWS_PROTOCOL = 1;', /^RUN_ROWS_PROTOCOL must be 2$/],
  ['has no projector', 'export const RUN_ROWS_PROTOCOL = 2;', /^projectRunRows is not a function$/],
  ['has empty keys', judgeWithKeys([]), /^RUN_ROW_KEYS must be a non-empty array of strings$/],
  ['has non-string keys', judgeWithKeys([1]), /^RUN_ROW_KEYS must be a non-empty array of strings$/],
  ['is missing the last required key', judgeWithKeys(keys.slice(0, -1)), invalidPrefix],
  ['reorders required keys', judgeWithKeys([keys[1], keys[0], ...keys.slice(2)]), invalidPrefix],
  ['renames a required key', judgeWithKeys([...keys.slice(0, -1), 'repository']), invalidPrefix],
  ['throws on import', "throw new Error('broken\\njudge');", /^broken judge$/],
];

for (const [condition, source, expectedReason] of brokenJudges) {
  test(`loading requires an update when the installed judge ${condition}`, async (t) => {
    const home = await makeHomeImage(t);
    if (source === null) await fs.unlink(judgePath(home));
    else await fs.writeFile(judgePath(home), source, 'utf8');

    const result = await loadHomeRunRows('projects', { homeRoot: home });
    const prefix = `llm-bridge projects: cannot load the run-row judge in ${home}. `;
    const suffix = '. Run llm-bridge update.';
    assert.deepEqual(Object.keys(result), ['error']);
    assert.ok(result.error.startsWith(prefix), result.error);
    assert.ok(result.error.endsWith(suffix), result.error);
    assert.doesNotMatch(result.error, /[\r\n\u2028\u2029]/);
    assert.match(result.error.slice(prefix.length, -suffix.length), expectedReason);
  });
}

test('passes through an appended key from the installed judge', async (t) => {
  const home = await makeHomeImage(t);
  const extendedKeys = [...keys, 'future'];
  await fs.writeFile(judgePath(home), judgeWithKeys(extendedKeys), 'utf8');

  const { judge } = await loadHomeRunRows('projects', { homeRoot: home });

  assert.deepEqual(judge.RUN_ROW_KEYS, extendedKeys);
});

test('projects reports invalid arguments before loading the installed judge', async () => {
  const result = await projects(['--bogus'], {
    get homeRoot() { assert.fail('argument validation should run before home loading'); },
  });

  assert.equal(result.exitCode, 2);
  assert.match(result.output, /unknown option/);
});

test('projects --json exits 1 without JSON when the installed judge is missing', async (t) => {
  const home = await makeHomeImage(t);
  await fs.unlink(judgePath(home));
  const runsRoot = makeTempTree('projects-missing-judge-');
  t.after(() => removeTempTree(runsRoot));
  const run = path.join(runsRoot, 'sample', '2026-08-06_090000_sample');
  await fs.mkdir(run, { recursive: true });
  await fs.writeFile(path.join(run, 'meta.json'), JSON.stringify({ agent: 'sample-agent', status: 'PASS' }), 'utf8');

  const result = spawnSync(process.execPath, isolatedNodeArgs(makeAccountProfile(), [BIN, 'projects', '--json']), {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: runsRoot },
  });

  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr || result.stdout);
  const diagnostic = (result.stderr + result.stdout).trim();
  assert.ok(diagnostic.startsWith(`llm-bridge projects: cannot load the run-row judge in ${home}. `), diagnostic);
  assert.match(diagnostic, /Run llm-bridge update\.$/);
  assert.doesNotMatch(diagnostic, /[\r\n]/);
});
