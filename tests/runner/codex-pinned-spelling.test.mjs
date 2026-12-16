import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { codexSpawnSpec, spawnCaptured, unsafeForCmd } from '../../src/home/lib/runner/codex-cmd.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const args = ['--version', 'a b', 'x&y'];
const marker = 'pinned-codex-fake';

for (const name of ['plain', 'with spaces', 'with & and ^', 'with (parens) and !', 'Кириллица и пробел']) {
  test(`cmd.exe runs the pinned Codex fake in ${name} with intact arguments`, async (t) => {
    if (process.platform !== 'win32') return t.skip('This proof uses the Windows cmd.exe transport.');
    const dir = path.join(makeTempTree('codex-pinned-'), name);
    fs.mkdirSync(dir);
    const executable = path.join(dir, 'codex.cmd');
    fs.writeFileSync(executable, [
      '@echo off',
      `echo ${marker}`,
      `"${process.execPath}" -e "process.argv.slice(1).forEach(arg => console.log(arg))" -- %*`,
      '',
    ].join('\r\n'), 'utf8');

    const spec = codexSpawnSpec(args, 'win32', executable);
    const result = await spawnCaptured(spec.command, spec.args, {
      ...spec.options, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split(/\r?\n/), [marker, ...args]);
  });
}

test('pinned Windows spelling refuses executable paths unsafe for cmd.exe', () => {
  for (const executable of ['C:\\percent%path\\codex.cmd', 'C:\\quote"path\\codex.cmd']) {
    assert.equal(unsafeForCmd(args, executable), executable);
    assert.throws(() => codexSpawnSpec(args, 'win32', executable), TypeError);
  }
});

test('pinning requires an absolute executable and cannot fall back to a lookup', () => {
  for (const platform of ['win32', 'linux']) {
    for (const executable of ['codex', '', undefined]) {
      assert.throws(() => codexSpawnSpec(args, platform, executable), TypeError);
    }
  }
  assert.throws(() => codexSpawnSpec(args, 'win32', '\\rooted\\codex.cmd'), TypeError);
});

test('omitting the executable preserves the exact legacy Windows spelling', () => {
  assert.deepEqual(codexSpawnSpec(args, 'win32'), {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', '"codex --version "a b" "x&y""'],
    options: { windowsVerbatimArguments: true, windowsHide: true },
  });
});
