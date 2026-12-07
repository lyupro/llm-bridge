/** Validates the closed OpenCode 2.4.5 log suffix for one Plan_84 D11 case. */
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeLogArgs, parseOpenCodeLog } from './host-tool-opencode-log.mjs';

const LOG_PATH = 'log/opencode.log';
const SERVE_ARGS = Object.freeze(['serve', '--stdio', '--port', '0']);
const EVENT_TYPES = ['provider.updated', 'model.updated', 'agent.updated', 'command.updated'];
const WINDOWS = process.platform === 'win32';
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const UNSIGNED_DECIMAL = /^(?:0|[1-9]\d*)$/u;

// D11 and docs/plans/recon/arbiter-plan84-s4c3b3-log-2026-12-07.md require
// rejecting extra fields even when existing log bytes and file identity match.
// Scout 2026-12-07_123422_plan84-s4c3b3-log-records-20261207 Q2 defines wire order.
const SIGNATURES = new Map([
  ['cli starting', ['message version channel local args role']],
  ['database schema bootstrap started', ['message migrations role']],
  ['database schema bootstrap completed', ['message migrations durationMs role']],
  ['watcher subscribe', ['message path type ignores http.span role', 'message path type ignores']],
  ['watcher started', [
    'message path type backend ignores http.span role', 'message path type backend ignores role',
  ]],
  ['location services booted', ['message directory workspaceID durationMs http.span role']],
  ['loading plugin', ['msg id entrypoint http.span role']],
  ['event', [
    'message event.id event.created event.type event.location.directory event.location.workspaceID event.data http.span role',
  ]],
  ['Sent HTTP response', ['message http.span role http.method http.url http.status']],
]);

function sameArgs(left, right) {
  return left.length === right.length && left.every((arg, index) => arg === right[index]);
}

function normalizeAbsolute(value) {
  if (typeof value !== 'string' || value.includes('\0') || !path.isAbsolute(value)) return null;
  const segments = value.split(WINDOWS ? /[\\/]/u : '/');
  if (segments.some((segment) => segment === '..' || segment === '.')) return null;
  const normalized = path.normalize(value);
  const root = path.parse(normalized).root;
  if (WINDOWS && root.length === 1) return null;
  const withoutTrailingSeparator = normalized.length > root.length && normalized.endsWith(path.sep)
    ? normalized.slice(0, -1) : normalized;
  return WINDOWS ? withoutTrailingSeparator.toLowerCase() : withoutTrailingSeparator;
}

function requireRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError();
  return value;
}

function requireArray(value, readItem) {
  if (!Array.isArray(value)) throw new TypeError();
  return Object.freeze(Array.from(value, readItem));
}

function requireString(value) {
  if (typeof value !== 'string') throw new TypeError();
  return value;
}

function requireAbsolute(value) {
  const normalized = normalizeAbsolute(value);
  if (!normalized) throw new TypeError();
  return normalized;
}

function readCaseEvidence(caseEvidence) {
  const { logPath, launches, hostWitnesses, caseRoots, moduleRoots, systemRoots, pluginDir, window,
    allowBootstrap } = requireRecord(caseEvidence);
  if (logPath !== LOG_PATH || typeof allowBootstrap !== 'boolean') throw new TypeError();

  const version = requireArray(requireRecord(launches).version, requireString);
  const run = requireArray(launches.run, requireString);
  if (!version.length || !run.length || sameArgs(version, run)
    || sameArgs(version, SERVE_ARGS) || sameArgs(run, SERVE_ARGS)) throw new TypeError();

  // The log cannot witness its own server startup (D11, arbiter pre-mortem).
  if (!Array.isArray(hostWitnesses) || hostWitnesses.length !== 1) throw new TypeError();
  const { pid, argv } = requireRecord(hostWitnesses[0]);
  const hostArgs = requireArray(argv, requireString);
  if (!Number.isSafeInteger(pid) || pid <= 0
    || !sameArgs(hostArgs.slice(-SERVE_ARGS.length), SERVE_ARGS)) throw new TypeError();

  const { project, home, configDir } = requireRecord(caseRoots);
  const configPath = requireAbsolute(configDir);
  const pluginPath = requireAbsolute(pluginDir);
  const shortPaths = ['AGENTS.md', 'skill', 'skills']
    .map((name) => requireAbsolute(path.join(configPath, name)));
  const { startMs, endMs } = requireRecord(window);
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || endMs < startMs
    || !Number.isSafeInteger(endMs - startMs)) throw new TypeError();

  // Capture the prepared inputs so later caller mutations cannot broaden the allowance.
  return Object.freeze({
    version, run, project, pluginDir, startMs, endMs, allowBootstrap,
    entrypoint: pathToFileURL(path.join(pluginDir, 'index.js')).href,
    directoryPaths: Object.freeze([configPath, pluginPath]),
    entriesPaths: Object.freeze([requireAbsolute(project), requireAbsolute(home),
      ...requireArray(systemRoots, requireAbsolute)]),
    moduleRoots: requireArray(moduleRoots, (absolute) => Object.freeze({
      absolute, normalized: requireAbsolute(absolute),
    })),
    shortPaths: Object.freeze(shortPaths),
  });
}

function readRecord(record) {
  const kind = record[3]?.value;
  const signature = record.map(({ key }) => key).join(' ');
  if (!SIGNATURES.get(kind)?.some((fields) => signature === 'timestamp level run ' + fields)) {
    return null;
  }
  // Keep the native quoting for Q3 literals, especially the bare empty event object.
  if (record.some(({ value, quoted }) => quoted !== (value === '' || /[\s"\\]/u.test(value)))) {
    return null;
  }
  const fields = Object.fromEntries(record.map(({ key, value }) => [key, value]));
  return { kind, fields };
}

function validateTime(fields, evidence) {
  if (!TIMESTAMP.test(fields.timestamp)) return false;
  const ms = Date.parse(fields.timestamp);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== fields.timestamp
    || ms < evidence.startMs || ms > evidence.endMs) return false;
  const elapsed = evidence.endMs - evidence.startMs;
  return [fields.durationMs, fields['http.span']].every((value) => value === undefined
    || (UNSIGNED_DECIMAL.test(value) && Number(value) <= elapsed));
}

function insideRoot(root, candidate) {
  return candidate !== root && candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function moduleFile(absolute, watchPath, roots) {
  return roots.some((root) => {
    if (!insideRoot(root.normalized, watchPath)) return false;
    try {
      // Resolve the entire path so a junction inside a module tree cannot admit an outside file.
      // Use the original spelling for filesystem lookups on case-sensitive directories.
      if (!lstatSync(absolute).isFile()) return false;
      const resolvedRoot = normalizeAbsolute(realpathSync(root.absolute));
      const resolvedFile = normalizeAbsolute(realpathSync(absolute));
      return resolvedRoot !== null && resolvedFile !== null && insideRoot(resolvedRoot, resolvedFile);
    } catch {
      return false;
    }
  });
}

function validateWatcher(kind, fields, evidence, watchers) {
  const watchPath = normalizeAbsolute(fields.path);
  if (!watchPath) return false;
  const short = evidence.shortPaths.includes(watchPath);
  if (short !== (fields['http.span'] === undefined)) return false;
  let type = 'file';
  if (!short) {
    if (evidence.directoryPaths.includes(watchPath)) type = 'directory';
    else if (evidence.entriesPaths.includes(watchPath)) type = 'entries';
    else if (!moduleFile(fields.path, watchPath, evidence.moduleRoots)) return false;
  }
  const directory = type === 'directory';
  if (fields.type !== type || fields.ignores !== (directory ? '6' : '0')) return false;
  // Key the pair by normalized path so separator and case aliases cannot add a second pair.
  if (kind === 'watcher subscribe') {
    if (watchers.has(watchPath)) return false;
    watchers.set(watchPath, 'subscribed');
  } else {
    if (watchers.get(watchPath) !== 'subscribed' || fields.backend !== (directory ? 'windows' : 'node')) {
      return false;
    }
    watchers.set(watchPath, 'started');
  }
  return true;
}

function validateServerRecord(kind, fields, evidence, state) {
  switch (kind) {
    case 'watcher subscribe':
    case 'watcher started':
      return validateWatcher(kind, fields, evidence, state.watchers);
    case 'database schema bootstrap started':
      if (!evidence.allowBootstrap || state.bootstrap !== 'none' || fields.migrations !== '70') return false;
      state.bootstrap = 'started';
      return true;
    case 'database schema bootstrap completed':
      if (state.bootstrap !== 'started' || fields.migrations !== '70') return false;
      state.bootstrap = 'completed';
      return true;
    case 'location services booted':
      if (state.location || fields.directory !== evidence.project || fields.workspaceID !== 'undefined') {
        return false;
      }
      state.location = true;
      return true;
    case 'loading plugin':
      if (state.plugin || fields.id !== evidence.pluginDir || fields.entrypoint !== evidence.entrypoint) {
        return false;
      }
      state.plugin = true;
      return true;
    case 'event': {
      const { 'event.id': id, 'event.type': type, 'event.created': created } = fields;
      const createdMs = Number(created);
      if (!state.events.has(type) || state.eventIds.has(id) || !/^evt_[0-9a-f]{12}[A-Za-z0-9]{14}$/u.test(id)
        || !UNSIGNED_DECIMAL.test(created) || createdMs < evidence.startMs
        || createdMs > Date.parse(fields.timestamp)
        || fields['event.location.directory'] !== evidence.project
        || fields['event.location.workspaceID'] !== 'undefined' || fields['event.data'] !== '{}') return false;
      state.events.delete(type);
      state.eventIds.add(id);
      return true;
    }
    case 'Sent HTTP response':
      // D12 (allow-exact), advisor 2026-12-07_141921_plan84-s4c3b4-http-record-20261207:
      // The response can arrive anywhere after startup, so enforce its count without fixing its position.
      if (state.httpResponse || fields['http.method'] !== 'GET'
        || fields['http.url'] !== '/api/event' || fields['http.status'] !== '200') return false;
      state.httpResponse = true;
      return true;
    default:
      return false;
  }
}

function validateSuffix(text, evidence) {
  const { records } = parseOpenCodeLog(text);
  if (!records) return false;
  const expectedLaunches = new Map([
    ['version', evidence.version], ['run', evidence.run], ['server', SERVE_ARGS],
  ]);
  const groups = new Map();
  const state = {
    watchers: new Map(), events: new Set(EVENT_TYPES), eventIds: new Set(),
    bootstrap: 'none', location: false, plugin: false, httpResponse: false,
  };
  for (const record of records) {
    const row = readRecord(record);
    if (!row) return false;
    const { kind, fields } = row;
    const { run, role } = fields;
    if (fields.level !== 'INFO' || !/^[0-9a-f]{8}$/u.test(run) || !validateTime(fields, evidence)) return false;
    if (kind === 'cli starting') {
      if (groups.has(run) || role !== 'cli' || fields.version !== '2.4.5' || fields.channel !== 'latest'
        || fields.local !== 'false') return false;
      const args = decodeLogArgs(fields.args);
      if (!args || fields.args !== JSON.stringify(args)) return false;
      const launch = [...expectedLaunches].find(([, expected]) => sameArgs(args, expected));
      if (!launch) return false;
      groups.set(run, launch[0]);
      expectedLaunches.delete(launch[0]);
    } else {
      // Q4 attributes rows by the startup argv. The short subscribe has no role.
      if (groups.get(run) !== 'server' || (role !== undefined && role !== 'server')
        || !validateServerRecord(kind, fields, evidence, state)) return false;
    }
  }
  // Plan_84 D11 (2026-12-07 ~14:12), scout 2026-12-07_140541_plan84-s4c3b4-log-reject-20261207:
  // The server can exit before emitting its events. The plugin's host witness proves launch.
  const eventsComplete = state.events.size === 0 || state.events.size === EVENT_TYPES.length;
  return expectedLaunches.size === 0 && state.location && state.plugin
    && eventsComplete && state.bootstrap !== 'started';
}

export function openCodeLogValidator(caseEvidence) {
  let evidence;
  try {
    evidence = readCaseEvidence(caseEvidence);
  } catch {
    throw new TypeError('Invalid OpenCode log case evidence');
  }
  return (logPath, text) => {
    if (logPath !== LOG_PATH) return false;
    try {
      return validateSuffix(text, evidence);
    } catch {
      // D11 keeps log bytes private, including on parser and filesystem failures.
      return false;
    }
  };
}
