/** Exercises Plan_86 D3 release selection through the real Windows command transport. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTempTree } from '../temp-tree.mjs';
import { READINESS_RELEASE, WORKER_RELEASE, RELEASE_FILE, writeReleases } from './fixtures/codex-home-root-guard/releases.mjs';

const runnerUrl = (file) => new URL(`../../src/home/lib/runner/${file}.mjs`, import.meta.url).href;

test('Windows home-root guard keeps the readiness shim despite a repo-local shadow', (t) => {
  if (process.platform !== 'win32') return t.skip('The fixture exercises the pinned codex.cmd through cmd.exe.');
  const root = makeTempTree('home-root-guard-shims-');
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  const shim = path.join(root, 'shim.mjs');
  const trace = path.join(root, 'trace');
  const list = path.join(root, RELEASE_FILE);

  // Plan_86 D3 makes context part of the evidence by withholding the release on any mismatch.
  fs.writeFileSync(shim, `
import fs from 'node:fs';
const [shim, ...args] = process.argv.slice(2);
const expectedRepo = ${JSON.stringify(repo)};
const isWorker = process.cwd() === expectedRepo;
const context = shim === 'readiness' && isWorker ? 'worker' : shim;
fs.appendFileSync(${JSON.stringify(trace)}, [context, ...args].join(' ') + '\\n', 'utf8');
const expectedCwd = isWorker ? expectedRepo : ${JSON.stringify(root)};
if (shim !== 'readiness' || process.cwd() !== expectedCwd || process.env.CODEX_HOME !== expectedRepo ||
    process.env.PYTHONUTF8 !== (isWorker ? '1' : '0')) process.exit(91);
if (args.length === 1 && args[0] === '--version') {
  console.log(isWorker ? ${JSON.stringify(WORKER_RELEASE.versionLine)} : ${JSON.stringify(READINESS_RELEASE.versionLine)});
} else if (isWorker || args.join(' ') !== 'login status') process.exit(92);
`, 'utf8');
  for (const [dir, context] of [[repo, 'shadow'], [bin, 'readiness']]) {
    fs.writeFileSync(path.join(dir, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${shim}" ${context} %*\r\n`, 'utf8');
  }
  const overridden = ['PATH', 'PATHEXT', 'PYTHONUTF8', 'CODEX_HOME', 'NODEFAULTCURRENTDIRECTORYINEXEPATH'];
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !overridden.includes(key.toUpperCase()))),
    PATH: bin, PATHEXT: '.CMD', CODEX_HOME: repo, PYTHONUTF8: '0',
  };
  const source = `
import assert from 'node:assert/strict';
import { probeCodexAvailability } from ${JSON.stringify(runnerUrl('codex-availability'))};
import { codexSpawnSpec, spawnCaptured } from ${JSON.stringify(runnerUrl('codex-cmd'))};
import { codexHomeRootRefusal } from ${JSON.stringify(runnerUrl('codex-home-root-guard'))};
import { lookupRelease } from ${JSON.stringify(runnerUrl('codex-home-root-refusal-releases'))};
const executable = ${JSON.stringify(path.join(bin, 'codex.CMD'))};
const probes = [];
const availability = await probeCodexAvailability({
  run: (command, args, options) => {
    probes.push(args);
    return spawnCaptured(command, args, options);
  },
});
assert.deepEqual(availability, { state: 'available', codex: { executable, versionLine: ${JSON.stringify(READINESS_RELEASE.versionLine)} } });
assert.deepEqual(probes, [
  ['/d', '/s', '/c', '""' + executable + '" --version"'],
  ['/d', '/s', '/c', '""' + executable + '" login status"'],
]);
const guardProbes = [];
const refusal = await codexHomeRootRefusal({
  agent: 'codex-build', repoRoot: ${JSON.stringify(repo)}, codex: availability.codex,
  lookup: (input) => lookupRelease({ ...input, file: ${JSON.stringify(list)} }),
  run: (command, args, options) => {
    guardProbes.push({ command, args });
    return spawnCaptured(command, args, options);
  },
});
const { command, args } = codexSpawnSpec(['--version'], 'win32', executable);
assert.deepEqual(guardProbes, [{ command, args }]);
assert.equal(process.env.PYTHONUTF8, '0');
console.log(refusal?.text ?? 'normal launch');
`;
  for (const release of [WORKER_RELEASE, READINESS_RELEASE]) {
    writeReleases(list, release);
    fs.writeFileSync(trace, '', 'utf8');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    if (release === WORKER_RELEASE) assert.ok(result.stdout.includes(WORKER_RELEASE.versionLine), result.stdout);
    else assert.equal(result.stdout.trim(), 'normal launch');
    assert.deepEqual(fs.readFileSync(trace, 'utf8').trimEnd().split('\n'), [
      'readiness --version', 'readiness login status', 'worker --version',
    ]);
  }
});
