/** OW-098 D57: Drive the private Windows Job Object over a bounded, fail-closed protocol. */
import { spawn } from 'node:child_process';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';

const HELPER = fileURLToPath(new URL('./owned-job-helper.ps1', import.meta.url));
export const MAX_FRAME_BYTES = 65_536;
const REQUEST_TIMEOUT_MS = 4_000;
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

const OWNER_STATES = {
  start: { from: ['new'], to: 'created' },
  resume: { from: ['created'], to: 'running' },
  list: { from: ['created', 'running', 'killed'] },
  trace: { from: ['created', 'running', 'killed'] },
  pipes: { from: ['created', 'running', 'killed'] },
  kill: { from: ['created', 'running'], to: 'killed' },
  close: { from: ['new', 'created', 'running', 'killed'], to: 'closed' },
};
const OBSERVER_STATES = {
  observe: { from: ['new'] },
  close: { from: ['new'], to: 'closed' },
};

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasIdentity(fact) {
  return isObject(fact) && Number.isInteger(fact.pid) && fact.pid > 0 &&
    typeof fact.created === 'string' && /^\d{1,20}$/.test(fact.created) && BigInt(fact.created) > 0n;
}

function isObservation(fact) {
  return isObject(fact) && Number.isInteger(fact.pid) && fact.pid > 0 &&
    (['absent', 'unknown'].includes(fact.status)
      ? fact.created === null && Number.isInteger(fact.error)
      : hasIdentity(fact) && ['alive', 'exited'].includes(fact.status));
}

const isPid = (value) => Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff;
const isUint = (value) => Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
const isTime = (value) => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) &&
  BigInt(value) <= 0x7fff_ffff_ffff_ffffn;
const uniquePids = (pids, limit) => Array.isArray(pids) && pids.length <= limit &&
  pids.every(isPid) && new Set(pids).size === pids.length;
const isSample = (value) => isObject(value) && isTime(value.sampledFrom) && isTime(value.sampledThrough);

function isTraceEntry(fact) {
  if (!isObject(fact) || !isPid(fact.pid) || !isTime(fact.seen)) return false;
  if (fact.status === 'missed') {
    return [fact.created, fact.parentPid, fact.image, fact.exited, fact.exitCode].every((field) => field === null);
  }
  if (!isTime(fact.created) || !(fact.parentPid === 0 || isPid(fact.parentPid)) ||
      typeof fact.image !== 'string' || !win32.isAbsolute(fact.image) || fact.image.includes('\0') ||
      fact.image.length > 1024) return false;
  return fact.status === 'exited' ? isTime(fact.exited) && isUint(fact.exitCode) :
    ['alive', 'unknown'].includes(fact.status) && fact.exited === null && fact.exitCode === null;
}

function isTrace(result) {
  if (!isSample(result) || result.clock !== 'utc-filetime' || typeof result.uncertainty !== 'string' ||
      !result.uncertainty.length || !['complete', 'overflow', 'portError'].every((key) => typeof result[key] === 'boolean') ||
      ![result.totalProcesses, result.activeProcesses].every((count) => count === null || isUint(count)) ||
      !(result.members === null || uniquePids(result.members, 64)) ||
      !Array.isArray(result.entries) || result.entries.length > 64 || !result.entries.every(isTraceEntry)) return false;
  if (!result.complete) return true;
  const live = result.entries.filter((entry) => entry.status === 'alive').map((entry) => entry.pid);
  return !result.overflow && !result.portError && result.totalProcesses === result.entries.length &&
    uniquePids(result.entries.map((entry) => entry.pid), 64) &&
    result.entries.every((entry) => ['alive', 'exited'].includes(entry.status)) &&
    result.members !== null && result.activeProcesses === live.length &&
    result.members.length === live.length && live.every((pid) => result.members.includes(pid));
}

function isPipes(result) {
  if (!isSample(result) || typeof result.stable !== 'boolean' || !uniquePids(result.unknown, 128) ||
      !Array.isArray(result.members) || !result.members.every((member) => isObject(member) && isTime(member.created)) ||
      !Array.isArray(result.groups) || result.groups.length > 256) return false;
  const known = result.members.map((member) => member.pid);
  if (!uniquePids(known, 64) || known.some((pid) => result.unknown.includes(pid))) return false;
  let handles = 0;
  return result.groups.every((group) => Array.isArray(group) && group.length > 0 &&
    group.every((holder) => {
      if (!isObject(holder) || !known.includes(holder.pid) || !isUint(holder.handles) || holder.handles === 0 ||
          typeof holder.stdout !== 'boolean' || typeof holder.stderr !== 'boolean') return false;
      handles += holder.handles;
      return handles <= 256;
    }) && uniquePids(group.map((holder) => holder.pid), 64));
}

export class Frames {
  #buffer = Buffer.alloc(MAX_FRAME_BYTES);
  #used = 0;
  #decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  *push(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      const length = end - offset;
      if (this.#used + length > this.#buffer.length) throw new Error('helper frame too large');
      chunk.copy(this.#buffer, this.#used, offset, end);
      this.#used += length;
      if (newline === -1) return;
      let value;
      try {
        value = JSON.parse(this.#decoder.decode(this.#buffer.subarray(0, this.#used)));
      } catch {
        throw new Error('malformed helper JSON frame');
      }
      this.#used = 0;
      if (!isObject(value)) throw new Error('helper frame must be a JSON object');
      yield value;
      offset = newline + 1;
    }
  }
}

function exitReason(code, signal) {
  switch (code) {
    case 78: return 'restricted-language-mode';
    case 124: return 'absolute deadline expired';
    case 75: return 'stdin closed';
    case 65: return 'invalid command or helper operation failed';
    default: return signal || String(code);
  }
}

function validateResult(request, result) {
  switch (request.cmd) {
    case 'start':
      return hasIdentity(result) && result.status === 'alive';
    case 'list':
      return Array.isArray(result) && result.every((fact) => hasIdentity(fact) && isObservation(fact));
    case 'trace':
      return isTrace(result);
    case 'pipes':
      return isPipes(result);
    case 'observe':
      return Array.isArray(result) && result.length === request.pids.length &&
        result.every((fact, index) => isObservation(fact) && fact.pid === request.pids[index]);
    default:
      return result === null;
  }
}

export class JobProtocol {
  #frames = new Frames();
  #state = 'new';
  #nextId = 0;
  #failure;
  #pending;
  #diagnostics = '';
  #states;
  #deadline;
  #timeout;
  #transport;

  constructor(transport, { deadline, timeoutMs, mode = 'owner' }) {
    this.#transport = transport;
    this.#states = mode === 'observer' ? OBSERVER_STATES : OWNER_STATES;
    this.#deadline = deadline;
    this.#timeout = timeoutMs;
    this.ready = this.#wait({ cmd: 'ready' });
    // The launcher exposes the child immediately so startup failures can still be attributed.
    this.ready.catch(() => {});
    transport.stdout.on('data', (chunk) => this.#receive(chunk));
    transport.stderr.on('data', (chunk) => {
      this.#diagnostics += chunk.subarray(0, 2048 - this.#diagnostics.length).toString('utf8');
      this.#diagnostics = this.#diagnostics.slice(0, 2048);
    });
    transport.stdin.on('error', (error) => this.#fail(error));
    transport.on('error', (error) => this.#fail(error));
    transport.once('exit', (code, signal) => {
      const detail = this.#diagnostics.trim();
      this.#fail(new Error(`helper exited: ${exitReason(code, signal)}${detail ? ` (${detail})` : ''}`), false);
    });
  }

  #wait(request) {
    const remaining = Math.min(this.#timeout, this.#deadline - Date.now());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#fail(new Error(`helper ${request.cmd} timed out`)), remaining);
      this.#pending = { request, timer, resolve, reject };
    });
  }

  #fail(error, terminate = true) {
    if (this.#failure || this.#state === 'closed') return;
    this.#failure = error;
    if (this.#pending) {
      clearTimeout(this.#pending.timer);
      this.#pending.reject(error);
      this.#pending = undefined;
    }
    this.#transport.stdin.destroy();
    if (terminate) this.#transport.kill();
  }

  #receive(chunk) {
    if (this.#failure) return;
    try {
      for (const frame of this.#frames.push(chunk)) {
        if (typeof frame.reason === 'string') throw new Error(`helper refused: ${frame.reason}`);
        const pending = this.#pending;
        if (!pending) throw new Error('unexpected helper frame');
        const { request } = pending;
        const ready = request.cmd === 'ready';
        const valid = ready
          ? frame.ready === true && hasIdentity(frame.process) && frame.process.status === 'alive' &&
            frame.process.pid === this.#transport.pid && frame.compilerStarts === 1
          : frame.id === request.id && validateResult(request, frame.result);
        if (!valid) throw new Error(`invalid helper reply to ${request.cmd}`);
        this.#pending = undefined;
        clearTimeout(pending.timer);
        if (request.cmd === 'close') {
          this.#state = 'closed';
          this.#transport.stdin.end();
        } else if (this.#states[request.cmd]?.to) {
          this.#state = this.#states[request.cmd].to;
        }
        pending.resolve(ready ? frame : frame.result);
      }
    } catch (error) {
      this.#fail(error);
    }
  }

  async request(cmd, parameters = {}) {
    await this.ready;
    if (this.#failure) throw this.#failure;
    const rule = Object.hasOwn(this.#states, cmd) ? this.#states[cmd] : undefined;
    if (!rule?.from.includes(this.#state) || this.#pending) throw new Error(`${cmd} out of order`);
    const request = { ...parameters, cmd, id: this.#nextId + 1 };
    const line = JSON.stringify(request);
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES) throw new Error('helper command too large');
    this.#nextId = request.id;
    const reply = this.#wait(request);
    try {
      this.#transport.stdin.write(`${line}\n`, (error) => {
        if (error) this.#fail(error);
      });
    } catch (error) {
      this.#fail(error);
    }
    return reply;
  }
}

function launch({ deadline, cwd, mode, timeoutMs, preserveTemp = false }) {
  if (process.platform !== 'win32') throw new Error('Windows Job Objects require Windows');
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) throw new Error('future absolute deadline required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('positive helper timeout required');
  if (!DRIVE_PATH.test(cwd ?? '')) throw new Error('drive-absolute disposable directory required');
  const root = process.env.SystemRoot;
  if (!DRIVE_PATH.test(root ?? '')) throw new Error('drive-absolute SystemRoot required');
  const executable = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(executable, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', HELPER, '-Deadline', String(deadline), '-Mode', mode,
  ], {
    cwd,
    env: preserveTemp ? process.env : { ...process.env, TEMP: cwd, TMP: cwd },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  });
  const protocol = new JobProtocol(child, { deadline, timeoutMs, mode });
  return { child, ready: protocol.ready, protocol };
}

export function launchOwnedJob({ deadline, cwd, timeoutMs = REQUEST_TIMEOUT_MS, preserveTemp }) {
  const { child, ready, protocol } = launch({ deadline, cwd, timeoutMs, preserveTemp, mode: 'owner' });
  return {
    child,
    ready,
    async start(executable, argv, workerCwd) {
      if (typeof executable !== 'string' || typeof workerCwd !== 'string' ||
          ![executable, workerCwd].every((value) => DRIVE_PATH.test(value) && !value.includes('\0')) ||
          !Array.isArray(argv) || argv.some((value) => typeof value !== 'string' || value.includes('\0'))) {
        throw new Error('invalid worker launch parameters');
      }
      return protocol.request('start', { executable, argv, cwd: workerCwd });
    },
    resume: () => protocol.request('resume'),
    list: () => protocol.request('list'),
    trace: () => protocol.request('trace'),
    pipes: () => protocol.request('pipes'),
    killWorker: () => protocol.request('kill'),
    close: () => protocol.request('close'),
  };
}

export function launchProcessObserver({ deadline, cwd, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const { child, ready, protocol } = launch({ deadline, cwd, timeoutMs, mode: 'observer' });
  return {
    child,
    ready,
    observe: (pids) => protocol.request('observe', { pids }),
    close: () => protocol.request('close'),
  };
}
