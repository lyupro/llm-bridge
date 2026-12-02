/** Guards the published package boundary (Plan_64 D14, OW-098 D5, Plan_86 D2). */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { parseJsonText } from '../../src/home/lib/json-file.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

test('npm dry-run excludes release-check scripts while retaining the shipped test runner', () => {
  const cache = makeTempTree('release-check-pack-cache-');
  {
    // D14: run npm's JS entry on Windows, avoiding a .cmd shim and any shell interpretation.
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const command = process.platform === 'win32' ? process.execPath : 'npm';
    const args = [...(process.platform === 'win32' ? [npmCli] : []), 'pack', '--dry-run', '--json'];
    const result = spawnSync(command, args, {
      cwd: repositoryRoot, shell: false, windowsHide: true, encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, npm_config_cache: cache },
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    assert.equal(result.status, 0, result.stderr);
    const packed = parseJsonText('npm pack --dry-run --json', result.stdout);
    assert.equal(packed.length, 1);
    const files = packed[0].files.map((entry) => entry.path.replaceAll('\\', '/'));
    assert.ok(files.includes('scripts/run-tests.mjs'));
    assert.equal(files.some((file) => file.startsWith('scripts/release-check/')), false);
    assert.equal(files.some((file) => file.includes('host-tool-records')), false, 'OW-103 D3 keeps attempt records out of the package');
    assert.equal(files.filter((file) => file === 'src/home/host-tool-versions.json').length, 1, 'Plan_84 D4 ships the allowlist in the home image');
    assert.equal(files.filter((file) => file === 'src/home/codex-home-root-refusal-releases.json').length, 1, 'Plan_86 D2 ships the release list in the home image');
    assert.ok(!files.includes('scripts/release-check/codex-home-root-refusal-releases.mjs'), 'Plan_86 D2 keeps the generator in the repository');
    assert.ok(!files.some((file) => file.split('/').includes('codex-home-root-refusal-records')), 'Plan_86 D2 keeps check records in the repository');
    assert.ok(files.includes('src/home/lib/runner/run-contract.mjs'));
    for (const repositoryFile of ['tests/runner/run-contract-snapshot.mjs', 'docs/run-contract.md']) {
      assert.ok(existsSync(path.join(repositoryRoot, repositoryFile)), `${repositoryFile} must exist on disk`);
      assert.ok(!files.includes(repositoryFile), `${repositoryFile} must stay out of the package`);
    }
    assert.equal(files.some((file) => file.startsWith('tests/') || file.startsWith('docs/')), false);
  }
});
