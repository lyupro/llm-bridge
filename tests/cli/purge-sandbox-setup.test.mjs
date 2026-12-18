import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBrandHome, resolveSandboxSetupRoot } from '../../src/home/lib/brand-home.mjs';
import { acquireKernelLock } from '../../src/home/lib/kernel-lock.mjs';
import { sandboxSetupLockAddress } from '../../src/home/lib/runner/sandbox-setup-transaction.mjs';
import { cooldownSandboxSetup, readySandboxSetup } from '../../src/home/lib/runner/sandbox-setup-record.mjs';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { removeTempTree } from '../temp-tree.mjs';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const key = 'a'.repeat(64);
const name = `${key}.json`;
const relative = `state/sandbox-setup/${name}`;
const side = `${name}.00000000-0000-4000-8000-000000000001.tmp`;
const ready = (setupKey) => readySandboxSetup({
  setupKey, modeKey: setupKey, token: 'test', now: Date.now(), fingerprint: null, observation: null,
});

const program = `
  import assert from 'node:assert/strict';
  import fs from 'node:fs';
  import path from 'node:path';
  import { resolveHost } from './cli/hosts.mjs';
  import { install } from './cli/install.mjs';
  import { uninstall } from './cli/uninstall.mjs';
  import { purge } from './cli/uninstall-purge.mjs';

  const [profile, mode, accountRoot, latePath, lateRecord] = process.argv.slice(1);
  const host = resolveHost({
    homedir: profile, host: path.join(profile, 'host'), codexHome: path.join(profile, 'codex'),
  });
  await install({ host });
  if (mode === 'relocated') {
    // Fail on even a metadata read. Comparing bytes alone cannot detect an unintended inspection.
    for (const [api, methods] of [
      [fs, ['lstatSync', 'statSync', 'readdirSync', 'openSync', 'readFileSync']],
      [fs.promises, ['lstat', 'stat', 'readdir', 'open', 'readFile']],
    ]) {
      for (const method of methods) {
        const read = api[method];
        api[method] = function (file, ...args) {
          if (typeof file === 'string') {
            const relative = path.relative(accountRoot, file);
            assert.ok(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative),
              method + ' reached the shared sandbox setup folder');
          }
          return read.call(this, file, ...args);
        };
      }
    }
  }
  const questions = [];
  const result = await (mode === 'plain' ? uninstall : purge)({
    host, packageRoot: process.cwd(), isTTY: true, dryRun: mode === 'dry',
    liveRunCheck: () => ({ verdict: 'clear', blocked: [], unknown: [] }),
    prompt(question) {
      questions.push(question);
      if (questions.length === 2 && latePath) fs.writeFileSync(latePath, lateRecord, 'utf8');
      return 'yes';
    },
  });
  process.stdout.write(JSON.stringify({ ...result, questions }));
`;

async function fixture(t) {
  const profile = makeAccountProfile();
  t.after(() => removeTempTree(profile));
  const home = resolveBrandHome({ homedir: profile, env: {} }).root;
  const accountRoot = resolveSandboxSetupRoot({ userHomedir: profile });
  const file = path.join(accountRoot, name);
  await fs.mkdir(accountRoot, { recursive: true });
  const bytes = JSON.stringify(ready(key));
  await fs.writeFile(file, bytes, 'utf8');
  const run = (mode, latePath = '', lateRecord = '') => {
    const env = {
      ...process.env, HOME: profile, USERPROFILE: profile, LLM_BRIDGE_RUNS_ROOT: path.join(profile, 'runs'),
    };
    if (mode === 'relocated') env.LLM_BRIDGE_HOME = path.join(profile, 'relocated-home');
    else delete env.LLM_BRIDGE_HOME;
    const child = spawnSync(process.execPath, isolatedNodeArgs(profile, [
      '--input-type=module', '--eval', program, profile, mode, accountRoot, latePath, lateRecord,
    ]), { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  return { profile, home, accountRoot, file, bytes, run };
}

test('default-layout purge consents to the ready record and removes the entire home', async (t) => {
  const tree = await fixture(t);
  const { questions, exitCode, output } = tree.run('purge');
  assert.equal(questions.length, 2);
  assert.ok(questions[1].includes(relative));
  assert.ok(questions[1].includes('config.json'));
  assert.equal(exitCode, 0, output);
  await assert.rejects(fs.lstat(tree.home), { code: 'ENOENT' });
});

test('plain uninstall keeps the record as purge-only data', async (t) => {
  const tree = await fixture(t);
  const { exitCode, output } = tree.run('plain');
  assert.equal(exitCode, 0, output);
  assert.match(output, /Kept .* for --purge/);
  assert.ok(output.includes(relative));
  assert.doesNotMatch(output, /unknown directory/);
  assert.equal(await fs.readFile(tree.file, 'utf8'), tree.bytes);
});

test('purge dry run lists the setup record with the other data and leaves it intact', async (t) => {
  const tree = await fixture(t);
  const { questions, exitCode, output } = tree.run('dry');
  assert.deepEqual(questions, []);
  assert.equal(exitCode, 0, output);
  const data = output.split('\n').find((line) => line.startsWith('Your data it would ask about'));
  assert.ok(data.includes(relative));
  assert.ok(data.includes('config.json'));
  assert.deepEqual(await fs.readdir(tree.accountRoot), [name]);
  assert.equal(await fs.readFile(tree.file, 'utf8'), tree.bytes);
  assert.ok((await fs.stat(path.join(tree.home, 'config.json'))).isFile());
});

test('setup files appearing at consent are reported and stay beyond the frozen plan', async (t) => {
  const tree = await fixture(t);
  const lateKey = 'b'.repeat(64);
  const lateName = `${lateKey}.json`;
  const late = path.join(tree.accountRoot, lateName);
  const bytes = JSON.stringify(ready(lateKey));
  const { questions, exitCode, output } = tree.run('purge', late, bytes);
  assert.equal(exitCode, 1, output);
  assert.ok(questions[1].includes(relative));
  assert.ok(!questions[1].includes(lateName));
  assert.ok(output.includes(`Appeared during purge: brand/state/sandbox-setup/${lateName}`));
  await assert.rejects(fs.lstat(tree.file), { code: 'ENOENT' });
  assert.equal(await fs.readFile(late, 'utf8'), bytes);
});

test('an active cooldown fails purge with its retry time and keeps its temporary', async (t) => {
  const tree = await fixture(t);
  const record = cooldownSandboxSetup({
    setupKey: key, token: 'test', now: Date.now(), retryAt: Date.now() + 120000,
  });
  await fs.writeFile(tree.file, JSON.stringify(record), 'utf8');
  await fs.writeFile(path.join(tree.accountRoot, side), 'staged', 'utf8');
  const { exitCode, output } = tree.run('purge');
  assert.equal(exitCode, 1, output);
  assert.ok(output.includes(`run uninstall --purge again at or after ${record.retryAt}`));
  assert.deepEqual((await fs.readdir(tree.accountRoot)).sort(), [name, side].sort());
});

test('purge fails promptly while the runner holds the same setup lock', async (t) => {
  const tree = await fixture(t);
  const lease = await acquireKernelLock({
    address: sandboxSetupLockAddress(tree.accountRoot, key), holder: { pid: process.pid },
    waitMs: 0, retry: false, queryHolder: false, label: 'sandbox setup test lock',
  });
  assert.equal(lease.held, true);
  try {
    const { exitCode, output } = tree.run('purge');
    assert.equal(exitCode, 1, output);
    assert.match(output, /lock held; run uninstall --purge again/);
    assert.equal(await fs.readFile(tree.file, 'utf8'), tree.bytes);
  } finally {
    await lease.release();
  }
});

test('purge names links and unknown files and keeps their contents', async (t) => {
  const tree = await fixture(t);
  const outside = path.join(tree.profile, 'outside');
  const linkName = `${'b'.repeat(64)}.json`;
  const link = path.join(tree.accountRoot, linkName);
  const unknown = path.join(tree.accountRoot, 'notes.txt');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'witness'), 'outside', 'utf8');
  await fs.symlink(outside, link, 'junction');
  await fs.writeFile(unknown, 'unknown', 'utf8');
  const { exitCode, output } = tree.run('purge');
  assert.equal(exitCode, 1, output);
  assert.ok(output.includes(`brand/state/sandbox-setup/${linkName} (link)`));
  assert.ok(output.includes('brand/state/sandbox-setup/notes.txt (unknown)'));
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
  assert.equal(await fs.readFile(path.join(outside, 'witness'), 'utf8'), 'outside');
  assert.equal(await fs.readFile(unknown, 'utf8'), 'unknown');
  await assert.rejects(fs.lstat(tree.file), { code: 'ENOENT' });
});

test('a relocated home purges without reading or changing the shared account folder', async (t) => {
  const tree = await fixture(t);
  const { questions, exitCode, output } = tree.run('relocated');
  assert.equal(exitCode, 0, output);
  assert.ok(!questions[1].includes(relative));
  await assert.rejects(fs.lstat(path.join(tree.profile, 'relocated-home')), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(tree.accountRoot), [name]);
  assert.equal(await fs.readFile(tree.file, 'utf8'), tree.bytes);
});
