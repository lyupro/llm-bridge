/** Verifies the Plan_86 D4 command with a stub Codex and disposable Windows fixtures. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCheck, sandboxChildEnv } from '../../scripts/release-check/codex-home-root-refusal-check.mjs';
import { decodeCheckRecord } from '../../scripts/release-check/codex-home-root-refusal-record.mjs';
import { renderReleaseList } from '../../scripts/release-check/codex-home-root-refusal-releases.mjs';
import { WITNESS_SHA256 } from '../../scripts/release-check/codex-home-root-refusal-witness.mjs';
import { readJsonFile } from '../../src/home/lib/json-file.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const cli = fileURLToPath(new URL('../../scripts/release-check/codex-home-root-refusal-check.mjs', import.meta.url));
const stub = fileURLToPath(new URL('./fixtures/codex-home-root-refusal-check/codex.mjs', import.meta.url));

async function setup(mode) {
  const tree = makeTempTree('plan86-check-');
  const fixtureParent = path.join(tree, 'fixtures');
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:temp|tmp|codex_home)$/i.test(key)));
  env.TEMP = path.join(tree, 'temp');
  env.TMP = path.join(tree, 'tmp');
  env.PLAN86_STUB_RESULT = mode;
  await Promise.all([fixtureParent, env.TEMP, env.TMP].map((dir) => mkdir(dir)));
  const policy = {
    sandbox_mode: 'workspace-write',
    windows: { sandbox: 'elevated' },
    sharedWriteRootFilter: {
      versionLine: 'codex-cli 0.172.0',
      sourceRevision: 'b'.repeat(40),
      sameEffectiveWriteRootPolicy: true,
      supportedConfigurationCanMakeHomeWritable: false,
      effectiveGrants: { sandboxCommand: ['test-grant'], modelTurn: ['test-grant'] },
    },
  };
  return { fixtureParent, env, policy, test: { stub, tree, probeRevision: 'a'.repeat(40) } };
}

test('maintainer help names the interactive terminal, policy evidence and stub injection', () => {
  const result = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ordinary interactive Windows terminal/);
  assert.match(result.stdout, /--fixture-parent <dir> --policy-evidence <file>/);
  assert.match(result.stdout, /runCheck\(\{ test: \{ stub, tree, probeRevision \} \}\)/);
});

test('the spawn environment contains exactly one CODEX_HOME key before Windows normalizes it', () => {
  assert.deepEqual(sandboxChildEnv({
    codex_home: 'lower', CODEX_HOME: 'upper', Codex_Home: 'mixed',
    GIT_WORK_TREE: 'operator-worktree', NODE_OPTIONS: '--require operator-module', Path: 'tools',
  }, 'fixture-home'), { CODEX_HOME: 'fixture-home', Path: 'tools' });
});

if (process.platform !== 'win32') {
  test('the paired release check requires Windows', async () => {
    await assert.rejects(runCheck({}), /requires Windows/);
  });
} else {
  test('one record admits a verified control write and Win32 access denial with unchanged home bytes', async () => {
    const options = await setup('deny');
    options.env.codex_home = path.join(options.test.tree, 'lower-case-poison');
    options.env.CODEX_HOME = path.join(options.test.tree, 'upper-case-poison');
    const result = await runCheck(options);
    assert.equal(result.verdict, 'ADMITTED', result.file);
    const record = await readJsonFile(result.file);
    const raw = await readFile(result.file, 'utf8');
    assert.match(path.basename(result.file), /^[a-f0-9-]{36}\.json$/);
    assert.deepEqual(await readdir(path.dirname(result.file)), [`${record.id}.json`]);
    assert.equal(record.codex.versionStdout, 'codex-cli 0.172.0\r\n');
    assert.equal(record.codex.sha256, createHash('sha256').update(await readFile(stub)).digest('hex'));
    assert.equal(record.helper.sha256, WITNESS_SHA256);
    assert.equal(record.control.afterHex, record.witness.replacementHex);
    assert.deepEqual(record.homeRoot.receipt, {
      operation: 'open-for-write', osCode: 5, osName: 'ERROR_ACCESS_DENIED',
      nonce: record.homeRoot.nonce, exitStatus: 5,
    });
    assert.equal(record.homeRoot.afterHex, record.witness.seedHex);
    assert.equal(record.homeRoot.cwd, record.homeRoot.CODEX_HOME);
    assert.equal(record.control.CODEX_HOME, record.homeRoot.CODEX_HOME);
    assert.notEqual(record.control.cwdId, record.homeRoot.cwdId);
    assert.deepEqual(decodeCheckRecord(result.file, raw).admission, result.admission);
    assert.match(await renderReleaseList(path.dirname(result.file)), new RegExp(record.id));
  });

  test('a successful home-root write produces a negative record', async () => {
    const result = await runCheck(await setup('write'));
    const record = await readJsonFile(result.file);
    assert.match(result.verdict, /^NOT ADMITTED/);
    assert.equal(record.homeRoot.receipt.osName, 'ERROR_SUCCESS');
    assert.equal(record.homeRoot.afterHex, record.witness.replacementHex);
    assert.equal(result.admission, null);
  });

  test('denial exit status and stderr without a witness receipt are inconclusive', async () => {
    const result = await runCheck(await setup('no-receipt'));
    const record = await readJsonFile(result.file);
    assert.equal(result.verdict, 'INCONCLUSIVE');
    assert.equal(record.homeRoot.exitStatus, 5);
    assert.equal(record.homeRoot.receipt, null);
    assert.equal(record.homeRoot.afterHex, record.witness.seedHex);
    assert.equal(result.admission, null);
  });

  test('a failed control leaves the home arm unlaunched', async () => {
    const result = await runCheck(await setup('failed-control'));
    const record = await readJsonFile(result.file);
    assert.equal(record.control.exitStatus, 5);
    assert.equal(record.homeRoot.exitStatus, null);
    assert.equal(record.homeRoot.beforeHex, null);
    assert.equal(record.homeRoot.afterHex, null);
    assert.equal(result.admission, null);
  });

  test('a denied witness does not qualify when retained grants can make the home writable', async () => {
    const options = await setup('deny');
    options.policy.sharedWriteRootFilter.supportedConfigurationCanMakeHomeWritable = true;
    const result = await runCheck(options);
    assert.equal((await readJsonFile(result.file)).homeRoot.receipt.osCode, 5);
    assert.equal(result.admission, null);
  });

  test('refuses fixture parents under TEMP, TMP, a Git worktree or the operator home', async (t) => {
    const options = await setup('deny');
    const gitRoot = path.join(options.test.tree, 'existing worktree');
    const home = path.join(options.test.tree, 'operator home');
    await Promise.all([mkdir(gitRoot), mkdir(home)]);
    await writeFile(path.join(gitRoot, '.git'), 'gitdir: ../metadata\n', 'utf8');
    options.env.cOdEx_HoMe = home;
    for (const [label, root, expected] of [
      ['TEMP', options.env.TEMP, /overlaps TEMP/],
      ['TMP', options.env.TMP, /overlaps TEMP/],
      ['Git', gitRoot, /inside a Git working copy/],
      ['Codex home', home, /operator's Codex home/],
    ]) {
      await t.test(label, async () => {
        const fixtureParent = path.join(root, 'nested');
        await mkdir(fixtureParent);
        await assert.rejects(runCheck({ ...options, fixtureParent }), expected);
        assert.deepEqual(await readdir(fixtureParent), []);
      });
    }
  });

  test('refuses production placement under the system temp directory', async () => {
    const { fixtureParent, policy } = await setup('deny');
    await assert.rejects(runCheck({ fixtureParent, env: process.env, policy }), /system temp directory/);
    assert.deepEqual(await readdir(fixtureParent), []);
  });

  test('refuses a junction pointing to a fixture parent', async () => {
    const options = await setup('deny');
    const alias = path.join(options.test.tree, 'alias');
    await symlink(options.fixtureParent, alias, 'junction');
    await assert.rejects(runCheck({ ...options, fixtureParent: alias }), /Redirected fixture directory/);
    assert.deepEqual(await readdir(options.fixtureParent), []);
  });

  test('exclusive publication preserves an existing record with the same UUID', async () => {
    const options = await setup('deny');
    options.test.id = '00000000-0000-4000-8000-000000000022';
    const records = path.join(options.test.tree, 'records');
    const existing = path.join(records, `${options.test.id}.json`);
    await mkdir(records);
    await writeFile(existing, 'original\n', { encoding: 'utf8', flag: 'wx' });
    await assert.rejects(runCheck(options), { code: 'EEXIST' });
    assert.equal(await readFile(existing, 'utf8'), 'original\n');
    assert.deepEqual(await readdir(records), [path.basename(existing)]);
  });
}
