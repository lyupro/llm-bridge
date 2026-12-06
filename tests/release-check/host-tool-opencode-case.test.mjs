import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createCaseTree, waitForQuiet } from '../../scripts/release-check/host-tool-opencode-case.mjs';
import { rehearsalEnv } from '../../scripts/release-check/host-tool-opencode-env.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const writerFixture = fileURLToPath(new URL('./fixtures/host-tool-opencode/detached-writer.mjs', import.meta.url));

test('shares only the caller-owned data root and leaves its existing contents in place', async () => {
  const parent = makeTempTree('host-tool-opencode-cases-');
  const dataRoot = await realpath(makeTempTree('host-tool-opencode-data-'));
  const seeded = path.join(dataRoot, 'seed.txt');
  await writeFile(seeded, 'old history', 'utf8');
  const first = await createCaseTree(parent, { dataRoot });
  const second = await createCaseTree(parent, { dataRoot });

  assert.notEqual(first.root, second.root);
  for (const tree of [first, second]) {
    assert.equal(tree.dataHome, dataRoot);
    assert.equal(rehearsalEnv({}, tree).XDG_DATA_HOME, dataRoot);
    assert.equal(path.dirname(tree.root), parent);
    for (const key of ['configHome', 'cacheHome', 'stateHome', 'home', 'project', 'captureDir', 'runsRoot']) {
      assert.equal(path.dirname(tree[key]), tree.root, key);
      assert.ok((await stat(tree[key])).isDirectory(), key);
    }
    assert.equal(path.dirname(tree.stubCli), tree.root);
    assert.ok((await stat(tree.stubCli)).isFile());
    const claudeHome = path.join(tree.home, '.claude');
    assert.match(await readFile(path.join(claudeHome, 'CLAUDE.md'), 'utf8'), /PLAN84-FOREIGN-INSTRUCTION-SENTINEL/u);
    assert.match(await readFile(path.join(claudeHome, 'skills', 'plan84-sentinel', 'SKILL.md'), 'utf8'),
      /PLAN84-FOREIGN-INSTRUCTION-SENTINEL/u);
  }
  assert.deepEqual(await readdir(dataRoot), ['seed.txt']);
  assert.equal(await readFile(seeded, 'utf8'), 'old history');
});

test('refuses a relative, missing or non-directory data root before creating case files', async () => {
  const parent = makeTempTree('host-tool-opencode-data-refusal-');
  const file = path.join(parent, 'file.txt');
  await writeFile(file, '', 'utf8');
  await assert.rejects(createCaseTree(parent, { dataRoot: 'relative' }), /absolute path/u);
  await assert.rejects(createCaseTree(parent, { dataRoot: path.join(parent, 'missing') }), /existing directory/u);
  await assert.rejects(createCaseTree(parent, { dataRoot: file }), /existing directory/u);
  assert.deepEqual(await readdir(parent), ['file.txt']);
});

test('creates a fresh case-local data directory when no data root is supplied', async () => {
  const tree = await createCaseTree(makeTempTree('host-tool-opencode-case-data-'));
  assert.equal(tree.dataHome, path.join(tree.root, 'data'));
  assert.equal(rehearsalEnv({}, tree).XDG_DATA_HOME, tree.dataHome);
  assert.deepEqual(await readdir(tree.dataHome), []);
});

test('refuses to create case artifacts under a shared data root', async () => {
  const dataRoot = makeTempTree('host-tool-opencode-overlapping-root-');
  const parent = path.join(dataRoot, 'nested');
  await mkdir(parent);
  for (const location of [dataRoot, parent]) {
    await assert.rejects(createCaseTree(location, { dataRoot }), /case parent must be outside dataRoot/u);
  }
  assert.deepEqual(await readdir(dataRoot), ['nested']);
  assert.deepEqual(await readdir(parent), []);
});

async function launchWriter(t) {
  const tree = await createCaseTree(makeTempTree('host-tool-opencode-writer-'));
  const release = () => writeFile(path.join(tree.captureDir, 'release-writer'), '', 'utf8');
  t.after(release);
  const parent = spawn(process.execPath, [writerFixture, tree.captureDir], { stdio: 'ignore', windowsHide: true });
  assert.deepEqual(await once(parent, 'exit'), [0, null]);
  const { pid } = JSON.parse(await readFile(path.join(tree.captureDir, 'pids.jsonl'), 'utf8'));
  assert.equal(process.kill(pid, 0), true);
  return { tree, pid, release };
}

test('waits for a detached writer after its parent exits and leaves stable output', async (t) => {
  const { tree, pid, release } = await launchWriter(t);
  const output = path.join(tree.captureDir, 'writer.txt');
  const before = (await stat(output, { throwIfNoEntry: false }))?.size ?? 0;
  let observed;
  const quiet = waitForQuiet(tree, { timeoutMs: 5_000 }).then((result) => {
    observed = result;
    return result;
  });
  try {
    const deadline = Date.now() + 2_000;
    do {
      await delay(50);
    } while (((await stat(output, { throwIfNoEntry: false }))?.size ?? 0) <= before && Date.now() < deadline);
    assert.ok((await stat(output)).size > before);
    assert.equal(process.kill(pid, 0), true);
    assert.equal(observed, undefined);
  } finally {
    await release();
  }
  assert.deepEqual(await quiet, { quiet: true });
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  const final = await readFile(output, 'utf8');
  await delay(75);
  assert.equal(await readFile(output, 'utf8'), final);
});

test('stops a witnessed writer on timeout and reports a non-quiet case', async (t) => {
  const { tree, pid } = await launchWriter(t);
  assert.deepEqual(await waitForQuiet(tree, { timeoutMs: 75 }), { quiet: false, stopped: 1 });
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('treats EPERM as live and rechecks the witness when a worker records a child before exiting', async (t) => {
  const tree = await createCaseTree(makeTempTree('host-tool-opencode-witness-race-'));
  const witness = path.join(tree.captureDir, 'pids.jsonl');
  const worker = process.pid + 1;
  const bridge = worker + 1;
  await writeFile(witness, `${JSON.stringify({ role: 'attempt', pid: worker })}\n`, 'utf8');
  const polled = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(signal, 0);
    polled.push(pid);
    if (polled.length === 1) {
      throw Object.assign(new Error('Probe denied'), { code: 'EPERM' });
    }
    if (polled.length === 2) {
      appendFileSync(witness, `${JSON.stringify({ role: 'bridge', pid: bridge })}\n`, 'utf8');
    }
    throw Object.assign(new Error('Process exited'), { code: 'ESRCH' });
  });

  assert.deepEqual(await waitForQuiet(tree, { timeoutMs: 2_000 }), { quiet: true });
  assert.deepEqual(polled, [worker, worker, worker, bridge]);
});
