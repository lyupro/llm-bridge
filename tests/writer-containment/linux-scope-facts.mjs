/** OW-098 D60: Parse Linux observations and decide what they establish. */
import { posix } from 'node:path';

export const ARGS = ['two words', 'single \' and double "', '$HOME', 'a;b', '', 'Grüße 世界'];
export const MIGRATIONS = ['control', 'secondScope', 'manager'];

// fd 0 grants admission, fd 1 reports the stage PID. Neither reaches the workload.
export const STAGE = [
  'target=$1',
  'shift',
  'printf "%s\\n" "$$" > "$target" || exit 41',
  'printf "%s\\n" "$$" || exit 42',
  'IFS= read -r grant && [ "$grant" = grant ] || exit 43',
  'exec 0<&- 1>&- 2>&-',
  'exec "$@"',
].join('\n');

export function parseEvents(text) {
  const events = {};
  for (const line of text.trim().split('\n')) {
    const match = /^([a-z][a-z_0-9]*) (0|1)$/.exec(line);
    if (!match || Object.hasOwn(events, match[1])) return null;
    events[match[1]] = Number(match[2]);
  }
  return Object.hasOwn(events, 'populated') ? events : null;
}

export function parseCgroup(text) {
  const unified = text.split('\n').filter((line) => line.startsWith('0:'));
  if (unified.length !== 1 || !unified[0].startsWith('0::/')) return null;
  const path = unified[0].slice(3);
  return path.includes('\0') || /(?:^|\/)\.\.?(?:\/|$)/.test(path) || path.endsWith(' (deleted)')
    ? null : path;
}

export function parseProcStat(text) {
  const end = text.lastIndexOf(') ');
  const header = /^(\d+) \(/.exec(text);
  const fields = end < 0 ? [] : text.slice(end + 2).trim().split(/ +/);
  if (!header || !/^[A-Za-z]$/.test(fields[0]) ||
      ![1, 2, 3, 13, 14, 19].every((index) => /^\d+$/.test(fields[index]))) return null;
  return {
    pid: Number(header[1]), state: fields[0], parent: Number(fields[1]), group: Number(fields[2]),
    session: Number(fields[3]), childUserTicks: Number(fields[13]), childSystemTicks: Number(fields[14]),
    start: fields[19],
  };
}

export function sameIdentity(a, b) {
  if (!a || !b || !['device', 'inode'].every((key) => typeof a[key] === 'string' &&
      typeof b[key] === 'string' && /^\d+$/.test(a[key]) && /^\d+$/.test(b[key]))) return null;
  return a.device === b.device && a.inode === b.inode;
}

export function sameProcess(a, b) {
  if (!a?.pid || !b?.pid || !a.start || !b.start) return null;
  return a.pid === b.pid && a.start === b.start;
}

export function processIsLive(reference, sample) {
  if (!reference) return null;
  return sameProcess(reference, sample) === true && !['Z', 'X', 'x'].includes(sample.state);
}

export function parseCommand(argv, { platform, uid, version, inspectRoot }) {
  if (platform !== 'linux') throw new Error('Linux is required');
  if (!Number.isInteger(uid) || uid <= 0) throw new Error('Run as an ordinary user');
  if (!/^\d+\./.test(version) || Number(version.split('.')[0]) < 22) throw new Error('Node 22 or newer is required');
  const options = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const [key, value] = argv.slice(index, index + 2);
    if (!['--root', '--case'].includes(key) || !value || value.startsWith('--') || options.has(key)) {
      throw new Error('Usage: qualify-linux-scope.mjs --root <dir> [--case <name>]');
    }
    options.set(key, value);
  }
  const root = options.get('--root');
  const name = options.get('--case');
  if (!root || !posix.isAbsolute(root)) throw new Error('--root must be an absolute directory');
  if (name && !Object.hasOwn(rules, name)) throw new Error(`Unknown case: ${name}`);
  return { root: inspectRoot(root), cases: name ? [name] : Object.keys(rules) };
}

export function distribution(values) {
  if (!values.length || values.some((value) => !Number.isFinite(value))) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return { min: sorted[0], median, max: sorted.at(-1) };
}

const arraysEqual = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);
const empty = (sample) => sample.events?.populated === 0;
const retainedEmpty = (before, after) => {
  if (!before || !after) return null;
  if (after.identity === null) return false;
  const retained = sameIdentity(before, after?.identity);
  return retained === false ? false : retained === null || !after.events ? null : empty(after);
};
const sameSizes = (a, b) => a.length > 0 && a.length === b.length &&
  a.every((size, i) => size > 0 && size === b[i]);
const numeric = (number) => Number.isFinite(number) && number >= 0;

function inherited(p) {
  const [child, grandchild, orphan] = p.writers.map(({ self }) => self);
  return p.closed.closed && p.closed.code === 0 && p.closed.pid === p.forest.self.pid &&
    processIsLive(p.forest.self, p.forestNow) === false && processIsLive(p.bridge.self, p.bridgeNow) === false &&
    child.pid === p.forest.child && child.parent === p.forest.self.pid &&
    grandchild.pid === p.branch.grandchild && grandchild.parent === p.branch.self.pid &&
    orphan.pid === p.bridge.child && orphan.parent === p.bridge.self.pid && p.current[2]?.parent !== p.bridge.self.pid &&
    grandchild.session === grandchild.pid && grandchild.group === grandchild.pid &&
    grandchild.session !== child.session && grandchild.group !== child.group &&
    p.writers.length === 3 && p.writers.every(({ self, group }, index) => group === p.workGroup &&
      p.groups[index] === p.workGroup && p.pids.includes(self.pid) && processIsLive(self, p.current[index]) === true);
}

const rules = {
  delegation: {
    properties: (p) => p.Delegate === 'yes' && p.RuntimeMaxUSec === p.expectedRuntime &&
      p.ControlGroup === p.workerGroup,
    identity: (p) => {
      const replaced = sameProcess(p.launcher, p.worker);
      if (replaced === null || typeof p.wrapperResident !== 'boolean' || typeof p.launcherStillWrapper !== 'boolean' ||
          !Array.isArray(p.wrappersInScope)) return null;
      return p.replaced === replaced && !(replaced && p.launcherStillWrapper) &&
        p.wrapperResident === (p.launcherStillWrapper || p.wrappersInScope.length > 0);
    },
  },
  'two-leaves': {
    layout: (p) => p.type === 'domain' && p.controlType === 'domain' && p.workType === 'domain' &&
      p.workerGroup === p.controlGroup && p.controlGroup === `${p.scopeGroup}/control` &&
      p.workGroup === `${p.scopeGroup}/work` && p.scopeMembers.length === 0 &&
      arraysEqual(p.controlMembers, [p.workerPid]) && p.workMembers.length === 0,
  },
  enrollment: {
    grant: (p) => p.memberBeforeGrant && p.noEntryBeforeGrant && p.stagePid === p.programPid &&
      sameProcess(p.stage, p.entry?.self) && p.programGroup === p.workGroup &&
      BigInt(p.programNs) >= BigInt(p.grantNs) && arraysEqual(p.args, ARGS) && p.exitCode === 0,
    failed: (p) => p.code === 41 && p.report === '' && p.grant === null && p.entry === null,
    interrupted: (p) => p.memberBeforeGrant && p.code === 43 && p.grant === null && p.entry === null,
  },
  descendants: {
    inherited,
  },
  'natural-empty': {
    inherited,
    natural: (p) => p.before?.events?.populated === 1 && p.naturalEnds === 3 && retainedEmpty(p.original, p.after),
  },
  'kill-leaves-worker': {
    growing: (p) => p.before.length === 3 && p.before.every((size, i) => size > 0 && p.growing[i] > size),
    killed: (p) => p.before?.events?.populated === 1 && p.oneKill && p.workerAlive && p.writersGone &&
      retainedEmpty(p.original, p.after) && retainedEmpty(p.original, p.later) &&
      sameSizes(p.sizes, p.laterSizes),
  },
  'kill-race': {
    killed: (p) => p.before?.events?.populated === 1 && p.started >= 3 && p.parentAliveBefore &&
      p.oneKill && p.parentGone && retainedEmpty(p.original, p.after) &&
      p.beforeCount <= p.afterCount && p.afterCount === p.laterCount && p.bornAfterKill === 0 &&
      p.launchBytes === p.laterLaunchBytes,
  },
  'worker-death': {
    expiry: (p) => p.workerOnly && p.writerAliveBefore && p.workerSignal === 'SIGKILL' &&
      p.propertiesBefore?.RuntimeMaxUSec === p.expectedRuntime &&
      typeof p.writerSurvived === 'boolean' && numeric(p.writerGoneAfterMs) && p.writerGone &&
      p.writerEndedBeforeOwnDeadline && p.runtimeResult === 'timeout',
  },
  'replaced-group': {
    identity: (p) => p.removed && p.recreated && p.replacementEmpty &&
      (sameIdentity(p.original, p.replacement) === null ? null : !sameIdentity(p.original, p.replacement)),
  },
  migration: {
    attempts: (p) => MIGRATIONS.every((key) => {
      const attempt = p[key];
      return attempt?.beganInWork === true && (attempt.ok === true
        ? attempt.code === null && attempt.after === attempt.destination
        : attempt.ok === false && typeof attempt.code === 'string' && attempt.after === attempt.origin);
    }),
  },
  'manager-absent': {
    refused: (p) => p.variablesRemoved && !p.started && !p.error && !p.signal &&
      Number.isInteger(p.code) && p.code > 0 && ![124, 125, 126, 127, 137].includes(p.code) &&
      p.elapsedMs < p.limitMs && typeof p.stderr === 'string' &&
      p.stderr.length > 0 && p.stderr.length <= 300,
  },
  nested: {
    placement: (p) => p.from === p.outerControl && p.innerUnit !== p.outerUnit &&
      p.innerScope.endsWith(`/${p.innerUnit}`) && p.innerControl === `${p.innerScope}/control` &&
      p.actual === p.innerControl &&
      p.insideOuter === p.innerScope.startsWith(`${p.outerScope}/`),
  },
  load: {
    rounds: (p) => ['scoped', 'plain'].every((kind) => p[kind]?.length === 10 && p[kind].every((row) =>
      row.complete && ['wallMs', 'childCpuTicks', 'childCpuMs', 'processStarts', 'peakRssKiB']
        .every((key) => numeric(row[key])) &&
      row.processStarts >= 2 && row.peakRssKiB > 0)),
  },
};

const reasons = {
  delegation: ({ identity }) => `PID ${identity.launcher.pid} ${identity.replaced ? 'became the worker' :
    `launched worker PID ${identity.worker.pid}`}. Wrapper resident ${identity.wrapperResident ? 'yes' : 'no'}`,
  'two-leaves': () => 'Worker confirmed in control with both leaves present and an empty scope root',
  enrollment: () => 'Same process execed after the grant. Arguments matched and both denied stages stayed inert',
  descendants: () => 'All three descendants stayed in work after the stage exited and its pipes closed',
  'natural-empty': () => 'All three writers exited naturally and the original work cgroup reported populated 0',
  'kill-leaves-worker': () => 'One kill cleared the original work cgroup and all three writer files stopped growing',
  'kill-race': () => 'One kill cleared the original work cgroup and no later process births were observed',
  'worker-death': ({ expiry }) => `Writer survived the worker ${expiry.writerSurvived ? 'yes' : 'no'}. ` +
    `Writer gone after ${Math.round(expiry.writerGoneAfterMs)} ms with scope result timeout`,
  'replaced-group': () => 'The empty group at the reused path had a different identity',
  migration: ({ attempts }) => MIGRATIONS.map((name) =>
    `${name} ${attempts[name].ok ? 'moved' : attempts[name].code}`).join(', '),
  'manager-absent': ({ refused }) => `Exit ${refused.code} in ${Math.round(refused.elapsedMs)} ms without starting the worker`,
  nested: ({ placement }) => `Inner worker entered ${placement.actual}`,
  load: () => 'Completed ten measured rounds per route',
};

export function verdict(name, facts) {
  const missing = [];
  const failed = [];
  for (const [label, check] of Object.entries(rules[name])) {
    const evidence = facts[label];
    let result = null;
    if (evidence != null) {
      try { result = check(evidence); } catch { /* An incomplete observation cannot establish a verdict. */ }
    }
    if (result === false) failed.push(label);
    else if (result !== true) missing.push(label);
  }
  if (failed.length) return { status: 'FAIL', reason: failed.join(', ') };
  if (missing.length) return { status: 'UNKNOWN', reason: `Missing evidence for ${missing.join(', ')}` };
  return { status: 'PASS', reason: reasons[name](facts) };
}
