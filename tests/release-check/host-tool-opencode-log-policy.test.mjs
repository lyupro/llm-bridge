import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { before, test } from 'node:test';
import { openCodeLogValidator } from '../../scripts/release-check/host-tool-opencode-log-policy.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { appendCliStart, appendServerRecords } from './fixtures/host-tool-opencode/fake-opencode-log.mjs';

const LOG_PATH = 'log/opencode.log';
const SERVE_ARGS = ['serve', '--stdio', '--port', '0'];
const PROMPT = 'Case prompt with "quotes" and a \\ backslash';
let evidence;
let suffix;
let bootstrapSuffix;
let moduleFile;
let outsideFile;

async function writeSuffix(dataHome, writerOptions) {
  const saved = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataHome;
  try {
    await appendCliStart(evidence.launches.version);
    await appendCliStart(evidence.launches.run);
    const serverRun = await appendCliStart(SERVE_ARGS);
    await appendServerRecords(serverRun, writerOptions);
    return await readFile(path.join(dataHome, 'opencode', LOG_PATH), 'utf8');
  } finally {
    if (saved === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = saved;
  }
}

before(async () => {
  const root = makeTempTree('opencode-log-policy-');
  const caseRoots = {
    project: path.join(root, 'case project'),
    home: path.join(root, 'home'),
    configDir: path.join(root, 'config', 'opencode'),
  };
  const pluginDir = path.join(root, 'plugin space');
  const moduleRoot = path.join(root, 'modules');
  const systemRoot = path.join(root, 'ProgramData');
  const outsideRoot = path.join(root, 'modules-other');
  moduleFile = path.join(moduleRoot, 'nested', 'helper.js');
  outsideFile = path.join(outsideRoot, 'outside.js');
  const pluginFile = path.join(pluginDir, 'index.js');
  await Promise.all([
    ...Object.values(caseRoots), pluginDir, systemRoot, path.dirname(moduleFile), outsideRoot,
  ].map((dir) => mkdir(dir, { recursive: true })));
  await Promise.all([moduleFile, outsideFile, pluginFile].map((file) => writeFile(file, '', 'utf8')));
  evidence = {
    logPath: LOG_PATH,
    launches: { version: ['--version'], run: ['run', '--model', 'test/model', PROMPT] },
    hostWitnesses: [{ pid: 1234, argv: ['opencode', ...SERVE_ARGS] }],
    caseRoots, pluginDir, moduleRoots: [moduleRoot, pluginDir], systemRoots: [systemRoot],
    window: { startMs: Date.now() - 2_000, endMs: 0 },
    allowBootstrap: false,
  };
  const options = {
    project: caseRoots.project,
    home: caseRoots.home,
    configFile: path.join(caseRoots.configDir, 'opencode.json'),
    pluginDir,
    systemRoots: evidence.systemRoots,
    moduleFiles: [moduleFile, pluginFile],
  };
  suffix = await writeSuffix(path.join(root, 'guarded-data'), { ...options, bootstrapped: false });
  bootstrapSuffix = await writeSuffix(path.join(root, 'seed-data'), { ...options, bootstrapped: true });
  evidence.window.endMs = Date.now() + 2_000;
});

function changeRow(text, predicate, change, occurrence = 0) {
  const lines = text.split('\n');
  const index = lines.findIndex((line) => predicate(line) && occurrence-- === 0);
  assert.notEqual(index, -1, 'fixture contains the row under test');
  lines[index] = change(lines[index]);
  return lines.join('\n');
}

function setField(row, key, value) {
  const escapedKey = key.replaceAll('.', '\\.');
  const pattern = new RegExp('(^| )' + escapedKey + '=(?:"(?:[^"\\\\]|\\\\.)*"|[^ ]+)', 'u');
  assert.match(row, pattern);
  return row.replace(pattern, (_, prefix) => prefix + key + '=' + value);
}

const has = (text) => (row) => row.includes(text);
const startup = has(' message="cli starting" ');
const subscribe = has(' message="watcher subscribe" ');
const started = has(' message="watcher started" ');
const event = has(' message=event ');
const plugin = has(' msg="loading plugin" ');
const location = has(' message="location services booted" ');
const bootstrapStarted = has(' message="database schema bootstrap started" ');
const timestamp = (row) => row.match(/^timestamp=([^ ]+)/u)[1];
const runToken = (row) => row.match(/ run=([^ ]+)/u)[1];
const eventId = (row) => row.match(/ event\.id=([^ ]+)/u)[1];
const duplicate = (row) => row + '\n' + row;

function removeRow(text, predicate) {
  const lines = text.split('\n');
  const index = lines.findIndex(predicate);
  assert.notEqual(index, -1, 'fixture contains the row under test');
  lines.splice(index, 1);
  return lines.join('\n');
}

function pathValue(value) {
  return /[\s"\\]/u.test(value) ? JSON.stringify(value) : value;
}

function changeWatchPath(text, current, replacement) {
  return text.replaceAll(' path=' + pathValue(current) + ' ', ' path=' + pathValue(replacement) + ' ');
}

function rejectsMutation(name, mutate, source = () => suffix, options = {}) {
  test(name, () => {
    const original = source();
    const validate = openCodeLogValidator({ ...evidence, ...options });
    assert.equal(validate(LOG_PATH, original), true);
    const changed = mutate(original);
    assert.notEqual(changed, original);
    assert.equal(validate(LOG_PATH, changed), false);
  });
}

test('accepts the fake guarded suffix and can be reused after a rejection', () => {
  const validate = openCodeLogValidator(evidence);
  assert.equal(validate(LOG_PATH, suffix), true);
  assert.equal(validate(LOG_PATH, ''), false);
  assert.equal(validate(LOG_PATH, suffix), true);
});

rejectsMutation('rejects a different prompt in the run argv',
  (text) => text.replace(PROMPT.slice(0, 11), 'Other prompt'));
rejectsMutation('rejects a duplicate startup',
  (text) => changeRow(text, startup, duplicate));
rejectsMutation('rejects a fourth run group',
  (text) => changeRow(text, startup, (row) => {
    const tokens = new Set(text.trimEnd().split('\n').map(runToken));
    const unused = ['00000000', '00000001', '00000002', '00000003'].find((token) => !tokens.has(token));
    return row + '\n' + setField(row, 'run', unused);
  }));
rejectsMutation('rejects a malformed run token',
  (text) => changeRow(text, startup, (row) => setField(row, 'run', 'FFFFFFFF')));
rejectsMutation('rejects an update record in the version group',
  (text) => changeRow(text, event, (row) => setField(row, 'run', runToken(text.split('\n')[0]))));
rejectsMutation('rejects a watcher for a nonexistent file under a module root',
  (text) => changeWatchPath(text, moduleFile, path.join(path.dirname(moduleFile), 'missing.js')));
rejectsMutation('rejects a watcher for an existing file outside all roots',
  (text) => changeWatchPath(text, moduleFile, outsideFile));
rejectsMutation('rejects a watcher for a directory under a module root',
  (text) => changeWatchPath(text, moduleFile, path.dirname(moduleFile)));
rejectsMutation('rejects traversal segments in a watcher path',
  (text) => changeWatchPath(text, moduleFile,
    path.dirname(moduleFile) + path.sep + '..' + path.sep + 'nested' + path.sep + 'helper.js'));
test('rejects a watcher for a file reached through a junction or directory symlink outside the root', async () => {
  const redirect = path.join(evidence.moduleRoots[0], 'redirect');
  await symlink(path.dirname(outsideFile), redirect, process.platform === 'win32' ? 'junction' : 'dir');
  const redirectedFile = path.join(redirect, path.basename(outsideFile));
  assert.equal((await readFile(redirectedFile, 'utf8')), '');
  const validate = openCodeLogValidator(evidence);
  assert.equal(validate(LOG_PATH, changeWatchPath(suffix, moduleFile, redirectedFile)), false);
});
rejectsMutation('rejects a duplicate subscribe',
  (text) => changeRow(text, subscribe, duplicate));
rejectsMutation('rejects a duplicate start',
  (text) => changeRow(text, started, duplicate));
rejectsMutation('rejects a start without a preceding subscribe',
  (text) => removeRow(text, subscribe));
rejectsMutation('rejects a short watcher outside the three config children',
  (text) => changeWatchPath(text, path.join(evidence.caseRoots.configDir, 'AGENTS.md'),
    path.join(evidence.caseRoots.configDir, 'other.md')));
rejectsMutation('rejects a short signature on an otherwise allowed ordinary path',
  (text) => changeRow(text, subscribe, (row) => row.replace(/ http\.span=\d+ role=server$/u, '')));
rejectsMutation('rejects an ordinary signature on a short config path',
  (text) => changeRow(text, (row) => subscribe(row) && row.includes('AGENTS.md'),
    (row) => row + ' http.span=28 role=server'));
test('compares watcher paths using native normalization', () => {
  const original = evidence.caseRoots.project;
  const equivalent = process.platform === 'win32' ? original.toUpperCase().replaceAll('\\', '/')
    : original + path.sep;
  const changed = changeWatchPath(suffix, original, equivalent);
  assert.notEqual(changed, suffix);
  assert.equal(openCodeLogValidator(evidence)(LOG_PATH, changed), true);
});
rejectsMutation('rejects watcher type drift',
  (text) => changeRow(text, subscribe, (row) => setField(row, 'type', 'directory')));
rejectsMutation('rejects watcher backend drift',
  (text) => changeRow(text, started, (row) => setField(row, 'backend', 'windows')));
rejectsMutation('rejects watcher ignores drift',
  (text) => changeRow(text, subscribe, (row) => setField(row, 'ignores', '6')));
rejectsMutation('rejects nonempty event data',
  (text) => changeRow(text, event, (row) => setField(row, 'event.data', '{secret:true}')));
rejectsMutation('rejects quoted empty event data',
  (text) => changeRow(text, event, (row) => setField(row, 'event.data', '"{}"')));
rejectsMutation('rejects a repeated event type',
  (text) => changeRow(text, event, (row) => setField(row, 'event.type', 'provider.updated'), 1));
rejectsMutation('rejects a missing event type',
  (text) => removeRow(text, event));
rejectsMutation('rejects a repeated event id', (text) => {
  const id = eventId(text.split('\n').find(event));
  return changeRow(text, event, (row) => setField(row, 'event.id', id), 1);
});
rejectsMutation('rejects a malformed event id',
  (text) => changeRow(text, event, (row) => setField(row, 'event.id', 'evt_123')));
rejectsMutation('rejects event creation time drift',
  (text) => changeRow(text, event, (row) => setField(row, 'event.created', String(Date.parse(timestamp(row)) + 1))));

for (const [description, creationTime] of [
  ['equal to its timestamp', (row) => Date.parse(timestamp(row))],
  ['1 ms earlier than its timestamp', (row) => Date.parse(timestamp(row)) - 1],
  ['at the case window start', () => evidence.window.startMs],
]) {
  test('accepts event creation time ' + description, () => {
    const changed = changeRow(suffix, event, (row) => setField(row, 'event.created', String(creationTime(row))));
    assert.equal(openCodeLogValidator(evidence)(LOG_PATH, changed), true);
  });
}
rejectsMutation('rejects event creation time earlier than the case window',
  (text) => changeRow(text, event, (row) => setField(row, 'event.created', String(evidence.window.startMs - 1))));
for (const [description, encode] of [
  ['a leading zero', (ms) => '0' + ms],
  ['a plus sign', (ms) => '+' + ms],
  ['a minus sign', (ms) => '-' + ms],
  ['a fractional part', (ms) => ms + '.0'],
]) {
  rejectsMutation('rejects event creation time with ' + description,
    (text) => changeRow(text, event, (row) => setField(row, 'event.created', encode(Date.parse(timestamp(row))))));
}

function keepEventRows(text, count) {
  return text.split('\n').filter((row) => !event(row) || count-- > 0).join('\n');
}

test('accepts a suffix with no event records', () => {
  const changed = keepEventRows(suffix, 0);
  assert.notEqual(changed, suffix);
  assert.equal(openCodeLogValidator(evidence)(LOG_PATH, changed), true);
});
for (const count of [1, 2, 3]) {
  rejectsMutation('rejects a partial event set with ' + count + ' of the 4 types',
    (text) => keepEventRows(text, count));
}
rejectsMutation('rejects a duplicate event type after all four types have been logged', (text) => {
  const rows = text.split('\n').filter(event);
  const ids = new Set(rows.map(eventId));
  const unusedId = ['A', 'B', 'C', 'D', 'E']
    .map((letter) => eventId(rows[0]).slice(0, -1) + letter)
    .find((id) => !ids.has(id));
  return text + setField(rows[0], 'event.id', unusedId) + '\n';
});

rejectsMutation('rejects an event at another directory',
  (text) => changeRow(text, event, (row) => setField(row, 'event.location.directory', pathValue(evidence.caseRoots.home))));
rejectsMutation('rejects event workspace drift',
  (text) => changeRow(text, event, (row) => setField(row, 'event.location.workspaceID', 'unrelated')));
rejectsMutation('rejects a missing location record',
  (text) => removeRow(text, location));
rejectsMutation('rejects a duplicate location record',
  (text) => changeRow(text, location, duplicate));
rejectsMutation('rejects a location at another directory',
  (text) => changeRow(text, location, (row) => setField(row, 'directory', pathValue(evidence.caseRoots.home))));
rejectsMutation('rejects location workspace drift',
  (text) => changeRow(text, location, (row) => setField(row, 'workspaceID', 'unrelated')));
rejectsMutation('rejects a missing plugin record',
  (text) => removeRow(text, plugin));
rejectsMutation('rejects a duplicate plugin record',
  (text) => changeRow(text, plugin, duplicate));
rejectsMutation('rejects a different plugin id',
  (text) => changeRow(text, plugin, (row) => setField(row, 'id', pathValue(evidence.caseRoots.home))));
rejectsMutation('rejects a different plugin entrypoint',
  (text) => changeRow(text, plugin, (row) => setField(row, 'entrypoint', 'file:///other/index.js')));
test('rejects bootstrap records for guarded cases and allows the witnessed seed form when enabled', () => {
  assert.equal(openCodeLogValidator(evidence)(LOG_PATH, bootstrapSuffix), false);
  assert.equal(openCodeLogValidator({ ...evidence, allowBootstrap: true })(LOG_PATH, bootstrapSuffix), true);
});
rejectsMutation('rejects a bootstrap migration count other than 70',
  (text) => changeRow(text, bootstrapStarted, (row) => setField(row, 'migrations', '71')),
  () => bootstrapSuffix, { allowBootstrap: true });
rejectsMutation('rejects a bootstrap completion without a start',
  (text) => removeRow(text, bootstrapStarted), () => bootstrapSuffix, { allowBootstrap: true });
rejectsMutation('rejects a timestamp outside the case window',
  (text) => changeRow(text, startup, (row) => setField(row, 'timestamp', new Date(evidence.window.startMs - 1).toISOString())));
rejectsMutation('rejects a timestamp without millisecond UTC encoding',
  (text) => changeRow(text, startup, (row) => setField(row, 'timestamp', timestamp(row).replace(/\.\d{3}Z$/u, 'Z'))));
rejectsMutation('rejects a span larger than the elapsed case window',
  (text) => changeRow(text, subscribe, (row) => setField(row, 'http.span',
    String(evidence.window.endMs - evidence.window.startMs + 1))));
rejectsMutation('rejects a noncanonical duration',
  (text) => changeRow(text, location, (row) => setField(row, 'durationMs', '037')));
rejectsMutation('rejects an unknown added key',
  (text) => changeRow(text, startup, (row) => row + ' extra=value'));
rejectsMutation('rejects the right keys in a different wire order',
  (text) => changeRow(text, startup, (row) => row.replace('channel=latest local=false', 'local=false channel=latest')));
rejectsMutation('rejects the wrong plugin discriminator spelling',
  (text) => changeRow(text, plugin, (row) => row.replace(' msg=', ' message=')));
for (const [key, value] of [['level', 'DEBUG'], ['version', '2.4.6'], ['channel', 'next'],
  ['local', 'true'], ['role', 'server']]) {
  rejectsMutation('rejects startup ' + key + ' drift',
    (text) => changeRow(text, startup, (row) => setField(row, key, value)));
}
rejectsMutation('rejects a noncanonical argv encoding with the right decoded arguments',
  (text) => changeRow(text, startup, (row) => row.replace('args="[', 'args="[ ')));
rejectsMutation('rejects a server row with the wrong role',
  (text) => changeRow(text, location, (row) => setField(row, 'role', 'cli')));

test('rejects a wrong comparator log path', () => {
  assert.equal(openCodeLogValidator(evidence)('other/opencode.log', suffix), false);
});

for (const [name, override] of [
  ['no host witnesses', () => ({ hostWitnesses: [] })],
  ['two host witnesses', () => ({ hostWitnesses: [...evidence.hostWitnesses, { pid: 2345, argv: SERVE_ARGS }] })],
  ['a host witness without the serve tail', () => ({ hostWitnesses: [{ pid: 1234, argv: ['serve'] }] })],
  ['an invalid host pid', () => ({ hostWitnesses: [{ pid: 0, argv: SERVE_ARGS }] })],
  ['the wrong declared log path', () => ({ logPath: 'log/other.log' })],
  ['a malformed launch vector', () => ({ launches: { ...evidence.launches, run: [12] } })],
  ['a sparse launch vector', () => ({ launches: { ...evidence.launches, run: Array(1) } })],
  ['indistinguishable launches', () => ({ launches: { ...evidence.launches, run: evidence.launches.version } })],
  ['a missing root list', () => ({ systemRoots: undefined })],
  ['a relative module root', () => ({ moduleRoots: ['relative'] })],
  ['a relative case path', () => ({ caseRoots: { ...evidence.caseRoots, home: 'relative' } })],
  ['a relative plugin directory', () => ({ pluginDir: 'relative' })],
  ['a backwards window', () => ({ window: { startMs: 100, endMs: 99 } })],
  ['an invalid window bound', () => ({ window: { ...evidence.window, endMs: NaN } })],
  ['a non-boolean bootstrap flag', () => ({ allowBootstrap: 'false' })],
]) {
  test('throws TypeError at construction for ' + name, () => {
    assert.throws(() => openCodeLogValidator({ ...evidence, ...override() }), TypeError);
  });
}

test('captures construction evidence even if the caller mutates it later', () => {
  const mutable = structuredClone(evidence);
  const validate = openCodeLogValidator(mutable);
  mutable.launches.run[3] = 'Other prompt';
  mutable.caseRoots.project = mutable.caseRoots.home;
  mutable.moduleRoots.length = 0;
  mutable.hostWitnesses[0].argv.length = 0;
  mutable.window.startMs = mutable.window.endMs;
  mutable.allowBootstrap = true;
  assert.equal(validate(LOG_PATH, suffix), true);
  assert.equal(validate(LOG_PATH, bootstrapSuffix), false);
});

test('returns only false on arbitrary malformed input', () => {
  const validate = openCodeLogValidator(evidence);
  for (const value of [null, 42, Symbol('private'), {}, Buffer.from(suffix), 'free text\n',
    'timestamp="unfinished\n', '\u0000\n', suffix.slice(0, -1), suffix.replaceAll('\n', '\r\n')]) {
    assert.equal(validate(LOG_PATH, value), false);
  }
});
