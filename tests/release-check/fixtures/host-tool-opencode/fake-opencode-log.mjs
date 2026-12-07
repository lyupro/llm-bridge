/** Writes native-shaped fixture logs for Plan_84 D11 without running OpenCode. */
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function encodeValue(value) {
  const text = String(value);
  if (text !== '' && !/[\s"\\]/u.test(text)) return text;
  return '"' + text.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
}

function record(run, fields, now = Date.now()) {
  const header = { timestamp: new Date(now).toISOString(), level: 'INFO', run };
  return Object.entries({ ...header, ...fields })
    .map(([key, value]) => key + '=' + encodeValue(value)).join(' ') + '\n';
}

async function appendRecords(text) {
  const directory = path.join(process.env.XDG_DATA_HOME, 'opencode', 'log');
  await mkdir(directory, { recursive: true });
  await appendFile(path.join(directory, 'opencode.log'), text, 'utf8');
}

export async function appendCliStart(args) {
  const run = randomBytes(4).toString('hex');
  await appendRecords(record(run, {
    message: 'cli starting', version: '2.4.5', channel: 'latest', local: false,
    args: JSON.stringify(args), role: 'cli',
  }));
  return run;
}

export async function appendServerRecords(run, {
  project, configFile, pluginDir, bootstrapped, home, systemRoots = [], moduleFiles = [],
}) {
  // Keep the wire order and value domains from Q2 and Q3 of scout run
  // 2026-12-07_123422_plan84-s4c3b3-log-records-20261207 so D11 can rehearse
  // each record signature without depending on the live host or provider.
  const records = [];
  const add = (fields, now) => records.push(record(run, fields, now));
  const server = { role: 'server' };
  let span = 28;
  const spanAndRole = () => ({ 'http.span': span++, ...server });

  if (bootstrapped) {
    add({ message: 'database schema bootstrap started', migrations: 70, ...server });
    add({ message: 'database schema bootstrap completed', migrations: 70, durationMs: 8, ...server });
  }

  // Q6 reserves short records for these case-config children. The ordinary
  // paths use the Q9 tuples so a D11 rehearsal exercises the same allowance.
  const configDir = path.dirname(configFile);
  for (const [watchPath, type, short] of [
    [project, 'entries', false],
    ...(home ? [[home, 'entries', false]] : []),
    ...systemRoots.map((root) => [root, 'entries', false]),
    [configDir, 'directory', false],
    [pluginDir, 'directory', false],
    ...moduleFiles.map((file) => [file, 'file', false]),
    ...['AGENTS.md', 'skill', 'skills'].map((name) => [path.join(configDir, name), 'file', true]),
  ]) {
    const directory = type === 'directory';
    const watcher = { path: watchPath, type, ignores: directory ? 6 : 0 };
    add({ message: 'watcher subscribe', ...watcher, ...(short ? {} : spanAndRole()) });
    const { ignores, ...subscription } = watcher;
    add({
      message: 'watcher started', ...subscription, backend: directory ? 'windows' : 'node', ignores,
      ...(short ? server : spanAndRole()),
    });
  }

  add({
    message: 'location services booted', directory: project, workspaceID: undefined, durationMs: 37,
    ...spanAndRole(),
  });
  add({
    msg: 'loading plugin', id: pluginDir, entrypoint: pathToFileURL(path.join(pluginDir, 'index.js')).href,
    ...spanAndRole(),
  });
  for (const type of ['provider.updated', 'model.updated', 'agent.updated', 'command.updated']) {
    const now = Date.now();
    add({
      message: 'event', 'event.id': 'evt_' + randomBytes(13).toString('hex'), 'event.created': now,
      'event.type': type, 'event.location.directory': project, 'event.location.workspaceID': undefined,
      'event.data': '{}', ...spanAndRole(),
    }, now);
  }
  await appendRecords(records.join(''));
}
