/** OW-098 D57: Supply self-expiring writers with predictable, independently observable ancestry. */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const [dir, expiryText, role, shape, ...received] = process.argv.slice(2);
const expiry = Number(expiryText);
if (!dir || !isAbsolute(dir) ||
    !['worker', 'child', 'grandchild', 'late', 'control'].includes(role) ||
    !['tree', 'race', 'single'].includes(shape) || !Number.isSafeInteger(expiry) ||
    expiry <= Date.now() || expiry > Date.now() + 120_000) {
  throw new Error('Expected an absolute disposable directory, fixture role, shape and bounded expiry');
}

function record(name, value) {
  writeFileSync(join(dir, name), JSON.stringify(value), 'utf8');
}

function start(next) {
  const requestedAt = Date.now();
  const child = spawn(process.execPath, [script, dir, expiryText, next, shape], {
    cwd: dir,
    // Avoid libuv's child-lifetime job. The Win32 ownership job still applies by inheritance.
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', (error) => record(`${next}.error.json`, { message: error.message }));
  if (child.pid) record(`${next}.launch.json`, { pid: child.pid, parent: process.pid, requestedAt });
  child.unref();
}

setTimeout(() => process.exit(0), expiry - Date.now());
record(`${role}.entered.json`, { pid: process.pid, at: Date.now() });
if (role === 'worker') record('arguments.json', received);
if (role === 'worker' && shape !== 'single') start('child');
if (role === 'child') start('grandchild');

let count = 0;
const write = () => appendFileSync(join(dir, `${role}.log`), `${++count}\n`, 'utf8');
function beginWriting() {
  write();
  setInterval(write, 45).unref();
}
if (role === 'late') {
  // Hold a newly created child in startup while the controller closes the job.
  // The startup marker and lack of heartbeat make the pre-close state observable.
  const gate = setInterval(() => {
    if (!existsSync(join(dir, 'release-late'))) return;
    clearInterval(gate);
    beginWriting();
  }, 20);
  gate.unref();
} else {
  beginWriting();
}

if (role === 'worker' && shape === 'race') {
  const gate = setInterval(() => {
    if (!existsSync(join(dir, 'start-late'))) return;
    clearInterval(gate);
    start('late');
  }, 20);
  gate.unref();
}
