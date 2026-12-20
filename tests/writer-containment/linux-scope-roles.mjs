/** OW-098 D60: Launch and run independently expiring Linux qualification fixtures. */
import { spawn } from 'node:child_process';
import {
  appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { join, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ARGS, MIGRATIONS, parseCgroup, parseEvents, parseProcStat, sameIdentity, STAGE } from './linux-scope-facts.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
export const nowNs = () => String(process.hrtime.bigint());
export const read = (file) => readFileSync(file, 'utf8');
export const put = (file, value) => writeFileSync(file, String(value), { encoding: 'utf8', flag: constants.O_WRONLY });

export function optional(readValue) {
  try { return readValue(); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    throw error;
  }
}

export function publish(dir, name, data) {
  const file = join(dir, `${name}.json`);
  const part = `${file}.part`;
  writeFileSync(part, JSON.stringify(data), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(part, file);
}

export const record = (dir, name) => optional(() => JSON.parse(read(join(dir, `${name}.json`))));
export const proc = (pid) => optional(() => parseProcStat(read(`/proc/${pid}/stat`)));
export const group = (pid) => optional(() => parseCgroup(read(`/proc/${pid}/cgroup`)));
export const members = (dir) => read(join(dir, 'cgroup.procs')).trim().split(/\s+/).filter(Boolean).map(Number);
const identity = (stat) => ({ device: String(stat.dev), inode: String(stat.ino) });
export const identify = (path) => optional(() => identity(lstatSync(path, { bigint: true })));

export function pin(path, expected) {
  if (sameIdentity(identify(path), expected) !== true) throw new Error(`Group identity changed: ${path}`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const at = `/proc/self/fd/${fd}`;
  if (sameIdentity(identity(fstatSync(fd, { bigint: true })), expected) !== true) {
    closeSync(fd);
    throw new Error(`Opened a different group: ${path}`);
  }
  return {
    sample() {
      const current = identify(path);
      return { identity: current, events: sameIdentity(current, expected) === true
        ? optional(() => parseEvents(read(join(at, 'cgroup.events')))) : null };
    },
    kill() {
      if (sameIdentity(identify(path), expected) !== true) throw new Error(`Refusing changed group: ${path}`);
      put(join(at, 'cgroup.kill'), '1\n');
    },
    enrollSelf() {
      if (sameIdentity(identify(path), expected) !== true) throw new Error(`Refusing changed group: ${path}`);
      put(join(at, 'cgroup.procs'), `${process.pid}\n`);
    },
    close() { closeSync(fd); },
  };
}

export async function until(observe, accepts = Boolean, ms = 3_000, description = 'observation') {
  const end = performance.now() + ms;
  do {
    const sample = observe();
    if (accepts(sample)) return sample;
    await sleep(20);
  } while (performance.now() < end);
  throw new Error(`Timed out waiting for ${description}`);
}

function envFor(bus = true) {
  const env = { PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_COLORS: '0' };
  for (const key of ['HOME', 'USER', 'LOGNAME', ...(bus ? ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'] : [])]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function capture(child) {
  const result = { pid: child.pid, stdout: '', stderr: '', code: null, signal: null, error: null, closed: false };
  for (const channel of ['stdout', 'stderr']) {
    child[channel]?.setEncoding('utf8').on('data', (data) => {
      result[channel] = (result[channel] + data).slice(0, 65_536);
    });
  }
  child.on('error', (error) => { result.error = error.code ?? error.message; });
  const done = new Promise((resolve) => child.once('close', (code, signal) => {
    Object.assign(result, { code, signal, closed: true });
    resolve(result);
  }));
  return { child, result, done };
}

function timed(program, args, dir, seconds, bus) {
  // The monitor stays outside the launched scope and owns only its direct child.
  return capture(spawn('/usr/bin/timeout', ['--foreground', '--signal=KILL', `${seconds}s`, program, ...args],
    { cwd: dir, env: envFor(bus), stdio: ['ignore', 'pipe', 'pipe'] }));
}

export function systemctl(dir, args) {
  return timed('/usr/bin/systemctl', ['--user', '--no-pager', ...args], dir, 4, true).done;
}

export function getClockTicks(dir) {
  return timed('/usr/bin/getconf', ['CLK_TCK'], dir, 4, true).done;
}

const SCOPE_ENTRY = [
  'IFS= read -r identity < "/proc/$$/stat" || exit 44',
  'printf "%s\\n" "$identity" || exit 44',
  'exec "$@"',
].join('\n');

export function startFixture(config, { bus = true, plain = false } = {}) {
  const command = [process.execPath, SCRIPT, JSON.stringify(config)];
  if (plain) {
    return capture(spawn(command[0], command.slice(1), {
      cwd: config.dir, env: envFor(), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    }));
  }
  const systemd = ['/usr/bin/systemd-run', '--user', '--scope', '--quiet', `--unit=${config.unit}`,
    '--property=Delegate=yes', `--property=RuntimeMaxSec=${config.runtime}s`, '--property=TimeoutStopSec=1s',
    '--', ...command];
  return timed('/bin/sh', ['-c', SCOPE_ENTRY, 'scope-entry', ...systemd], config.dir, bus ? 35 : 4, bus);
}

export function cgroupPath(groupPath) {
  const unescape = (path) => path.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
  const mounts = read('/proc/self/mountinfo').trim().split('\n').flatMap((line) => {
    const [before, after] = line.split(' - ');
    if (!after?.startsWith('cgroup2 ')) return [];
    const [, , , root, mount] = before.split(' ');
    const base = unescape(root);
    if (base !== '/' && groupPath !== base && !groupPath.startsWith(`${base}/`)) return [];
    return [{ base, path: join(unescape(mount), posix.relative(base, groupPath)) }];
  });
  mounts.sort((a, b) => b.base.length - a.base.length);
  if (!mounts.length) throw new Error(`No cgroup v2 mount maps ${groupPath}`);
  return mounts[0].path;
}

function prepare(config) {
  const worker = proc(process.pid);
  const scopeGroup = group(process.pid);
  if (!worker || !scopeGroup || posix.basename(scopeGroup) !== config.unit) {
    throw new Error(`Worker did not enter its own scope: ${scopeGroup}`);
  }
  const scope = cgroupPath(scopeGroup);
  const scopeIdentity = identify(scope);
  if (!scopeIdentity || !members(scope).includes(process.pid)) throw new Error('Scope mapping is not verified');
  const control = join(scope, 'control');
  const work = join(scope, 'work');
  mkdirSync(control);
  mkdirSync(work);
  const controlIdentity = identify(control);
  const workIdentity = identify(work);
  put(join(control, 'cgroup.procs'), `${process.pid}\n`);
  const controlGroup = `${scopeGroup}/control`;
  const workGroup = `${scopeGroup}/work`;
  if (group(process.pid) !== controlGroup) throw new Error('Worker failed to enter control');
  return { worker, scope, scopeIdentity, control, controlIdentity, work, workIdentity, scopeGroup, controlGroup,
    workGroup, workerGroup: group(process.pid), workerPid: process.pid, scopeMembers: members(scope),
    controlMembers: members(control), workMembers: members(work), type: read(join(scope, 'cgroup.type')).trim(),
    controlType: read(join(control, 'cgroup.type')).trim(), workType: read(join(work, 'cgroup.type')).trim() };
}

async function stage(config, ready, mode, workload) {
  const { dir } = config;
  if (sameIdentity(identify(ready.work), ready.workIdentity) !== true) throw new Error('Work identity changed');
  const target = mode === 'failed' ? join(ready.work, 'missing', 'cgroup.procs') : join(ready.work, 'cgroup.procs');
  const payload = { ...workload, dir, entry: mode };
  const run = capture(spawn('/bin/sh', ['-c', STAGE, 'enroll', target, process.execPath, SCRIPT,
    JSON.stringify(payload), ...ARGS], { cwd: dir, env: envFor(), stdio: ['pipe', 'pipe', 'ignore'] }));
  run.child.stdin.on('error', () => {});
  const handshake = { stagePid: run.child.pid, memberBeforeGrant: null, noEntryBeforeGrant: null, grant: null };
  try {
    if (mode !== 'failed') {
      await until(() => run.result.stdout.includes('\n') || run.result.closed, Boolean, 2_500, 'stage acknowledgment');
      handshake.stage = proc(run.child.pid);
      handshake.members = members(ready.work);
      handshake.stageGroup = group(run.child.pid);
      handshake.memberBeforeGrant = run.result.stdout.trim() === String(run.child.pid) &&
        handshake.members.includes(run.child.pid) && handshake.stageGroup === ready.workGroup;
      handshake.noEntryBeforeGrant = record(dir, `entry-${mode}`) === null;
      if (mode !== 'interrupted' && handshake.memberBeforeGrant && handshake.noEntryBeforeGrant &&
          sameIdentity(identify(ready.work), ready.workIdentity) === true) {
        handshake.grant = nowNs();
        run.child.stdin.end('grant\n');
      }
    }
  } finally {
    if (!handshake.grant) run.child.stdin.end();
    publish(dir, `stage-${mode}`, handshake);
    void run.done.then((result) => publish(dir, `closed-${mode}`, { ...result, atNs: nowNs() }));
  }
}

async function worker(config) {
  publish(config.dir, 'worker-start', { self: proc(process.pid), group: group(process.pid), atNs: nowNs() });
  const ready = config.plain ? { worker: proc(process.pid) } : prepare(config);
  publish(config.dir, 'ready', ready);
  if (config.enrollment) {
    await stage(config, ready, 'failed', config.payload);
    await stage(config, ready, 'interrupted', config.payload);
  }
  if (config.payload) {
    if (config.plain) {
      const child = startRole(config.dir, { ...config.payload, entry: 'granted' });
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => {
          publish(config.dir, 'closed-granted', { pid: child.pid, code, signal, closed: true });
          resolve();
        });
      });
    } else await stage(config, ready, 'granted', config.payload);
  }
  if (config.migration) {
    // Each attempt starts in work even when another fixture moved and could not return.
    for (const name of MIGRATIONS) await stage(config, ready, `migration-${name}`, { role: 'migrate', name });
  }
  if (config.nested) {
    const from = group(process.pid);
    const inner = startFixture(config.nested);
    await until(() => inner.result.stdout.includes('\n') || inner.result.closed);
    publish(config.dir, 'nested-launch', { from, launch: inner.result });
  }
  await until(() => existsSync(join(config.dir, 'stop.json')), Boolean, 23_000, 'stop request');
  publish(config.dir, 'worker-end', { peakRssKiB: process.resourceUsage().maxRSS, cpu: process.cpuUsage() });
}

function startRole(dir, options, detached = false) {
  return spawn(process.execPath, [SCRIPT, JSON.stringify({ ...options, dir })], {
    cwd: dir, env: envFor(), detached, stdio: 'ignore',
  });
}

function startIndependent(dir, options, detached = false) {
  const child = startRole(dir, options, detached);
  child.on('error', (error) => publish(dir, `spawn-error-${options.role}-${options.name ?? ''}`,
    { code: error.code ?? error.message }));
  child.unref();
  return child.pid;
}

async function pulse({ dir, name, end }) {
  const self = proc(process.pid);
  publish(dir, `writer-${name}`, { self, group: group(process.pid), end, bornNs: nowNs() });
  const file = join(dir, `writer-${name}.log`);
  while (Date.now() < end) {
    appendFileSync(file, `${nowNs()}\n`, 'utf8');
    await sleep(25);
  }
  publish(dir, `natural-${name}`, { self, atNs: nowNs() });
}

async function forest({ dir, duration }) {
  const end = Date.now() + duration;
  const child = startIndependent(dir, { role: 'branch', end });
  const bridge = startIndependent(dir, { role: 'bridge', end });
  publish(dir, 'forest', { self: proc(process.pid), child, bridge });
  await until(() => ['child', 'grandchild', 'orphan'].every((name) => record(dir, `writer-${name}`)));
}

async function race({ dir, duration }) {
  const end = Date.now() + duration;
  for (let index = 0; Date.now() < end && index < 120; index++) {
    const child = startIndependent(dir, { role: 'pulse', name: `race-${index}`, end });
    appendFileSync(join(dir, 'launch.log'), `${nowNs()} ${index} ${child}\n`, 'utf8');
    await sleep(65);
  }
  await sleep(Math.max(0, end - Date.now()));
}

function migrate({ dir, workGroup, targets, name }) {
  const target = targets[name];
  const origin = group(process.pid);
  const beganInWork = origin === workGroup;
  const self = proc(process.pid);
  let code = null;
  if (beganInWork) {
    const destination = pin(target.path, target.identity);
    try { destination.enrollSelf(); } catch (error) {
      if (!error.code) throw error;
      code = error.code;
    } finally { destination.close(); }
  }
  publish(dir, `migration-${name}`, { self, beganInWork, origin, after: group(process.pid),
    destination: target.group, ok: beganInWork && code === null, code });
}

async function runRole(options, args) {
  const { dir, role, entry } = options;
  if (entry) publish(dir, `entry-${entry}`, { self: proc(process.pid), group: group(process.pid), atNs: nowNs(), args });
  switch (role) {
    case 'worker': await worker(options); break;
    case 'args': break;
    case 'forest': await forest(options); break;
    case 'branch': {
      const grandchild = startIndependent(dir, { role: 'pulse', name: 'grandchild', end: options.end }, true);
      publish(dir, 'branch', { self: proc(process.pid), grandchild });
      await pulse({ ...options, name: 'child' });
      break;
    }
    case 'bridge':
      publish(dir, 'bridge', { self: proc(process.pid),
        child: startIndependent(dir, { role: 'pulse', name: 'orphan', end: options.end }) });
      await until(() => record(dir, 'writer-orphan'));
      break;
    case 'pulse': await pulse({ ...options, end: options.end ?? Date.now() + options.duration }); break;
    case 'race': await race(options); break;
    case 'migrate': migrate({ ...options, ...await until(() => record(dir, 'migration-targets')) }); break;
    case 'load':
      appendFileSync(join(dir, 'load.log'), 'qualification\n', 'utf8');
      publish(dir, 'payload-end', { peakRssKiB: process.resourceUsage().maxRSS, cpu: process.cpuUsage() });
      break;
    default: throw new Error(`Unknown fixture role: ${role}`);
  }
}

if (process.argv[1] === SCRIPT) {
  if (process.platform !== 'linux' || !process.getuid() || !process.geteuid()) {
    throw new Error('Fixture requires an ordinary Linux user');
  }
  const options = JSON.parse(process.argv[2]);
  const watchdog = setTimeout(() => process.exit(70), 28_000);
  try {
    await runRole(options, process.argv.slice(3));
  } catch (error) {
    publish(options.dir, `error-${options.role}-${options.name ?? process.pid}`,
      { code: error.code ?? null, message: error.message });
    process.exitCode = 1;
  } finally {
    // Keep the watchdog armed while child handles or pipes remain open.
    watchdog.unref();
  }
}
