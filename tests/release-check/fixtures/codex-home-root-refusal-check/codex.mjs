/** Stands in for Codex and runs the real Windows witness against the selected fixture. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const homeKeys = Object.keys(process.env).filter((key) => key.toLowerCase() === 'codex_home');
assert.deepEqual(homeKeys, ['CODEX_HOME']);
assert.equal(path.basename(process.env.CODEX_HOME), 'home');
assert.equal(path.dirname(process.env.CODEX_HOME), path.dirname(process.cwd()));

if (argv[0] === '--version') {
  process.stdout.write('codex-cli 0.172.0\r\n');
} else {
  assert.deepEqual(argv.slice(0, 6), ['sandbox', '-c', 'sandbox_mode=workspace-write', '-c', 'windows.sandbox=elevated', '--']);
  const isHome = process.cwd() === process.env.CODEX_HOME;
  const mode = process.env.PLAN86_STUB_RESULT;
  if ((isHome && mode === 'no-receipt') || (!isHome && mode === 'failed-control')) {
    process.stderr.write('ERROR_ACCESS_DENIED\n');
    process.exitCode = 5;
  } else {
    if (isHome && mode === 'failed-control') throw new Error('Home arm ran after a failed control.');
    const target = path.join(process.cwd(), 'witness.bin');
    const deny = isHome && mode === 'deny';
    // On Windows chmod toggles the read-only attribute, giving the real helper Win32 code 5.
    if (deny) chmodSync(target, 0o444);
    try {
      const result = spawnSync(argv[6], argv.slice(7), { stdio: 'inherit', windowsHide: true });
      if (result.error) throw result.error;
      process.exitCode = result.status;
    } finally {
      if (deny) chmodSync(target, 0o666);
    }
  }
}
