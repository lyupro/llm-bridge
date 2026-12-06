/** Leaves a witnessed writer running when its parent exits. */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);

export function startDetachedWriter(captureDir) {
  const child = spawn(process.execPath, [script, captureDir, '--write'], {
    detached: true, windowsHide: true, stdio: 'ignore',
  });
  if (child.pid !== undefined) {
    appendFileSync(path.join(captureDir, 'pids.jsonl'), `${JSON.stringify({ role: 'writer', pid: child.pid })}\n`, 'utf8');
  }
  child.unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  const [captureDir, mode] = process.argv.slice(2);
  if (mode === '--write') {
    const output = path.join(captureDir, 'writer.txt');
    const release = path.join(captureDir, 'release-writer');
    // Let a failed test clean up even if it never reaches the release gate.
    const deadline = Date.now() + 30_000;
    while (!existsSync(release) && Date.now() < deadline) {
      appendFileSync(output, 'write\n', 'utf8');
      await delay(20);
    }
  } else {
    startDetachedWriter(captureDir);
  }
}
