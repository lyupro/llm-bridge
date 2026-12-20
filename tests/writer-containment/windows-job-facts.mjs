/** OW-098 D59: Validate the worker-held job protocol and qualification evidence. */
import { TextDecoder } from 'node:util';

export const MAX_FRAME = 65_536;
export const KILL_ON_CLOSE = 0x2000;
const MAX_I64 = 0x7fff_ffff_ffff_ffffn;
const exact = (object, keys) => object !== null && typeof object === 'object' &&
  !Array.isArray(object) && Object.keys(object).length === keys.length &&
  keys.every((key) => Object.hasOwn(object, key));
export const pid = (value) => Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff;
export const wide = (value) => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) &&
  BigInt(value) <= MAX_I64;
export const identity = (value) => exact(value, ['pid', 'created']) && pid(value.pid) && wide(value.created);
export const sameProcess = (left, right) => Boolean(left?.created) &&
  left.pid === right?.pid && left.created === right?.created;
const count = (value) => Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
const measure = (value) => Number.isFinite(value) && value >= 0;
const detail = (value) => typeof value === 'string' && value.length > 0 && value.length <= 2048;
const unique = (values) => new Set(values).size === values.length;
const identList = (values) => Array.isArray(values) && values.every(identity) &&
  unique(values.map(({ pid, created }) => `${pid}/${created}`));

export function validRequest(request) {
  const keys = ['version', 'mode', 'challenge', 'worker'];
  const settle = request?.mode === 'settle';
  return exact(request, settle ? [...keys, 'handle', 'graceMs'] : keys) && request.version === 1 &&
    (settle || request.mode === 'setup') && identity(request.worker) &&
    typeof request.challenge === 'string' && /^[a-f0-9]{64}$/.test(request.challenge) &&
    (!settle || (wide(request.handle) && count(request.graceMs) && request.graceMs <= 10_000));
}

function snapshot(value, worker, helper) {
  return exact(value, ['active', 'total', 'members']) && value.active === 2 &&
    count(value.total) && value.total >= value.active && identList(value.members) &&
    value.members.length === 2 && value.members.some((item) => sameProcess(item, worker)) &&
    value.members.some((item) => sameProcess(item, helper));
}

function validResult(reply, request) {
  const data = reply.result;
  if (request.mode === 'setup') {
    return exact(data, ['status', 'handle', 'inheritable', 'flags', 'member']) &&
      data.status === 'ready' && wide(data.handle) && data.inheritable === false &&
      data.flags === KILL_ON_CLOSE && data.member === true;
  }
  const base = ['status', 'terminated'];
  if (!identList(data?.terminated) || data.terminated.some((item) =>
    sameProcess(item, request.worker) || sameProcess(item, reply.helper))) return false;
  if (data.status === 'unknown') return exact(data, [...base, 'reason']) && detail(data.reason);
  if (data.status === 'occupied') {
    return exact(data, [...base, 'members']) && Array.isArray(data.members) && data.members.length > 0 &&
      unique(data.members.map((item) => item?.pid)) && data.members.every((item) =>
        exact(item, ['pid', 'created', 'error']) && pid(item.pid) &&
        item.pid !== request.worker.pid && item.pid !== reply.helper.pid &&
        (item.created === null || wide(item.created)) && detail(item.error));
  }
  return data.status === 'empty' && exact(data, [...base, 'proof']) &&
    Array.isArray(data.proof) && data.proof.length === 2 &&
    data.proof.every((value) => snapshot(value, request.worker, reply.helper)) &&
    data.proof[0].total === data.proof[1].total;
}

export function parseReply(bytes, request, helperPid) {
  if (!validRequest(request) || bytes.length < 2 || bytes.length > MAX_FRAME ||
    bytes.indexOf(10) !== bytes.length - 1) throw new Error('incomplete or multiple helper records');
  const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const value = JSON.parse(json);
  const tokens = json.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]/gs);
  const scopes = [];
  for (let i = 0; i < (tokens?.length ?? 0); i++) {
    const token = tokens[i];
    if (token === '{' || token === '[') scopes.push(new Set());
    else if (token === '}' || token === ']') scopes.pop();
    else if (tokens[i + 1] === ':') {
      const key = JSON.parse(token);
      if (scopes.at(-1).has(key)) throw new Error('duplicate helper record field');
      scopes.at(-1).add(key);
    }
  }
  if (!exact(value, ['version', 'mode', 'challenge', 'worker', 'helper', 'result', 'metrics']) ||
    value.version !== request.version || value.mode !== request.mode || value.challenge !== request.challenge ||
    !identity(value.worker) || !sameProcess(value.worker, request.worker) ||
    !identity(value.helper) || value.helper.pid !== helperPid || value.helper.pid === value.worker.pid ||
    !exact(value.metrics, ['startupMs', 'compileMs', 'nativeMs', 'cpuMs', 'compilerCpuMs', 'peakBytes', 'processStarts']) ||
    !['startupMs', 'compileMs', 'nativeMs', 'cpuMs', 'compilerCpuMs', 'peakBytes'].every((key) => measure(value.metrics[key])) ||
    value.metrics.peakBytes <= 0 || value.metrics.processStarts !== 2 || !validResult(value, request)) {
    throw new Error('invalid helper record');
  }
  return value;
}

export function distribution(values) {
  if (!values.length || !values.every(measure)) return null;
  const order = [...values].sort((a, b) => a - b);
  return { min: order[0], median: (order[Math.floor((order.length - 1) / 2)] + order[Math.floor(order.length / 2)]) / 2,
    max: order.at(-1) };
}

export const REFUSALS = ['stale-time', 'wrong-pid', 'wrong-challenge', 'truncated', 'killed', 'hang'];
const empty = (run) => run.settle?.result.status === 'empty';
const stable = (run) => run.writes?.after > 0 && run.writes.after === run.writes.later;
const ended = (run, field) => run[field]?.length > 0 && run[field].every((item) => item.state === 'gone');
const admitted = (run) => run.setup?.result.status === 'ready' && run.enrollment?.member === true &&
  run.enrollment.flags === KILL_ON_CLOSE && run.enrollment.inheritable === false &&
  run.helperAfter?.state === 'gone' && sameProcess(run.setup.worker, run.worker);
const denied = (run) => ['occupied', 'unknown'].includes(run.settle?.result.status);

const checks = {
  setup: {
    enrollment: admitted,
  },
  chain: {
    path: (run) => run.chain?.before.length === 3 && run.chain.before.every((member) => member.member && member.state === 'alive'),
    drainage: (run) => run.chain?.pipes.code === 0 && !run.chain.pipes.signal && run.chain.pipes.stdout &&
      run.chain.pipes.stderr && run.chain.pipes.stdin && run.chain.parentsGone &&
      run.chain.after?.member === true && run.chain.after.state === 'alive',
  },
  'clean-end': { natural: (run) => ended(run, 'after') && empty(run) && run.settle.result.terminated.length === 0 },
  leftovers: {
    live: (run) => run.before?.length > 0 && run.before.every((item) => item.state === 'alive') && run.writes?.grew,
    settled: (run) => ended(run, 'after') && run.workerAfter?.state === 'alive' && stable(run) && empty(run),
  },
  'birth-race': {
    racing: (run) => run.race?.countBefore > 0 && run.race.countAfter > run.race.countBefore,
    result: (run) => denied(run) || (empty(run) && ended(run, 'after') && run.race?.late === 0),
  },
  'same-name': {
    matches: (run) => run.names?.worker === true && run.names.helper === true,
    ended: (run) => empty(run) && ended(run, 'after') && run.workerAfter?.state === 'alive' &&
      run.nameTargets?.length === 2 &&
      run.nameTargets.every((target) => run.settle.result.terminated.some((item) => sameProcess(target, item))),
  },
  'cannot-end': {
    denied: (run) => run.restriction?.denied === true && run.after?.[0]?.state === 'alive' && denied(run),
    expiry: (run) => ended(run, 'expired') && run.restriction?.naturalExpiry === true,
  },
  'worker-death': {
    death: (run) => run.workerExit?.signal === 'SIGKILL' && run.before?.[0]?.state === 'alive' &&
      ended(run, 'after') && stable(run) && measure(run.deathDelayMs) && run.deathDelayMs < 1_500,
  },
  'worker-death-during-settle': {
    overlap: (run) => run.workerExit?.signal === 'SIGKILL' && run.pinned?.at <= run.beforeKill?.[1]?.at &&
      run.beforeKill.every((item) => item.state === 'alive') &&
      // The enclosing job of Node ends the writer and the helper together, so one sample may catch either of them.
      ['alive', 'gone'].includes(run.overlap?.writer) && ['alive', 'gone'].includes(run.overlap?.helper) &&
      run.helperEnd?.at <= run.settleDeadline,
    death: (run) => ended(run, 'after') && stable(run),
  },
  'leaked-handle': {
    // A foreign handle keeps the job open, yet Node puts itself into a kill-on-close job of its own at its first
    // spawn. The setup helper is that spawn, so our job nests inside and ends with the worker (measured 2026-12-20).
    // Both outcomes are facts about the host. Only a contradictory observation is a failure.
    retained: (run) => run.workerExit?.signal === 'SIGKILL' && run.overlap?.helper === 'alive' &&
      (run.overlap.writer === 'alive' ? run.writes?.retained === true :
        run.overlap.writer === 'gone' && run.writes?.retained === false),
    released: (run) => run.helperEnd?.code === 0 && ended(run, 'after') && stable(run),
  },
  refusals: {
    bounded: (run) => REFUSALS.every((name) => {
      const item = run.refusals?.[name];
      return item?.refused === true && item.helperEnded === true && !item.workload && item.elapsedMs <= item.boundMs;
    }),
  },
  nested: {
    assignment: (run) => run.outer?.before?.member === true && run.outer.before.flags === KILL_ON_CLOSE &&
      (run.innerRefusal ? run.innerRefusal.stage === 'assign worker' && run.innerRefusal.exited === true :
        admitted(run) && run.outer.after?.member === true && run.outer.after.flags === KILL_ON_CLOSE),
  },
  load: {
    rounds: (run) => run.bounded?.length === 5 && run.plain?.length === 5 &&
      run.bounded.every((row) => row.chain === true && row.setup?.processStarts === 2 && row.settle?.processStarts === 2 &&
        [row.setup, row.settle].every((m) => ['wallMs', 'cpuMs', 'compilerCpuMs', 'peakBytes', 'startupMs', 'compileMs', 'nativeMs']
          .every((key) => measure(m[key])))) &&
      run.plain.every((row) => row.chain === true && row.processStarts === 3 && measure(row.wallMs)),
  },
};

export const CASES = Object.keys(checks);

export function verdict(name, run) {
  const unknown = [];
  const failed = [];
  for (const [label, check] of Object.entries(checks[name])) {
    let result;
    try { result = check(run); } catch { /* Missing evidence is inconclusive. */ }
    if (result === false && !run.error) failed.push(label);
    if (result !== true) unknown.push(label);
  }
  if (failed.length) return { status: 'FAIL', reason: failed.join(', ') };
  if (run.error || unknown.length) return { status: 'UNKNOWN', reason: run.error || unknown.join(', ') };
  return { status: 'PASS' };
}
