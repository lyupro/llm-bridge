/** Verifies the Plan_84 D11 grammar and the fixture evidence consumed by the next slice. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeLogArgs, parseOpenCodeLog } from '../../scripts/release-check/host-tool-opencode-log.mjs';
import { qualifyOpenCode } from '../../scripts/release-check/host-tool-opencode-qualify.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const header = 'timestamp=2026-12-07T12:55:00.123Z level=INFO run=ab12cd34';
const headerFields = [['timestamp', '2026-12-07T12:55:00.123Z'], ['level', 'INFO'], ['run', 'ab12cd34']];
const args = ['run', 'Use "quote" and C:\\path'];
const spanAndRole = [['http.span', '28'], ['role', 'server']];

// Each Q2 signature from scout 2026-12-07_123422_plan84-s4c3b3-log-records-20261207
// has a hand-written wire example to check the parser independently of the fake writer.
const catalogue = [
  [
    String.raw`message="cli starting" version=2.4.5 channel=latest local=false args="[\"run\",\"Use \\\"quote\\\" and C:\\\\path\"]" role=cli`,
    [['message', 'cli starting', true], ['version', '2.4.5'], ['channel', 'latest'], ['local', 'false'],
      ['args', JSON.stringify(args), true], ['role', 'cli']],
  ],
  [
    'message="database schema bootstrap started" migrations=70 role=server',
    [['message', 'database schema bootstrap started', true], ['migrations', '70'], ['role', 'server']],
  ],
  [
    'message="database schema bootstrap completed" migrations=70 durationMs=8 role=server',
    [['message', 'database schema bootstrap completed', true], ['migrations', '70'], ['durationMs', '8'], ['role', 'server']],
  ],
  [
    String.raw`message="watcher subscribe" path="C:\\case project" type=directory ignores=6 http.span=28 role=server`,
    [['message', 'watcher subscribe', true], ['path', 'C:\\case project', true], ['type', 'directory'],
      ['ignores', '6'], ...spanAndRole],
  ],
  [
    'message="watcher subscribe" path=/config type=entries ignores=0',
    [['message', 'watcher subscribe', true], ['path', '/config'], ['type', 'entries'], ['ignores', '0']],
  ],
  [
    'message="watcher started" path=/project type=directory backend=windows ignores=6 http.span=28 role=server',
    [['message', 'watcher started', true], ['path', '/project'], ['type', 'directory'], ['backend', 'windows'],
      ['ignores', '6'], ...spanAndRole],
  ],
  [
    'message="watcher started" path=/config/opencode.json type=file backend=node ignores=0 role=server',
    [['message', 'watcher started', true], ['path', '/config/opencode.json'], ['type', 'file'], ['backend', 'node'],
      ['ignores', '0'], ['role', 'server']],
  ],
  [
    'message="location services booted" directory=/project workspaceID=undefined durationMs=37 http.span=28 role=server',
    [['message', 'location services booted', true], ['directory', '/project'], ['workspaceID', 'undefined'],
      ['durationMs', '37'], ...spanAndRole],
  ],
  [
    'msg="loading plugin" id=/probe entrypoint=file:///probe/index.js http.span=28 role=server',
    [['msg', 'loading plugin', true], ['id', '/probe'], ['entrypoint', 'file:///probe/index.js'], ...spanAndRole],
  ],
  [
    'message=event event.id=evt_123456789abcABCDEFGHIJKLMN event.created=' + Date.parse(headerFields[0][1])
      + ' event.type=provider.updated event.location.directory=/project event.location.workspaceID=undefined'
      + ' event.data={} http.span=28 role=server',
    [['message', 'event'], ['event.id', 'evt_123456789abcABCDEFGHIJKLMN'],
      ['event.created', String(Date.parse(headerFields[0][1]))], ['event.type', 'provider.updated'],
      ['event.location.directory', '/project'], ['event.location.workspaceID', 'undefined'], ['event.data', '{}'],
      ...spanAndRole],
  ],
];

test('parses all ten Q2 signatures in wire order and decodes the JSON argv separately', () => {
  const text = catalogue.map(([line]) => header + ' ' + line + '\n').join('');
  const result = parseOpenCodeLog(text);
  assert.deepEqual(result, {
    records: catalogue.map(([, fields]) => [...headerFields, ...fields]
      .map(([key, value, quoted = false]) => ({ key, value, quoted }))),
  });
  assert.deepEqual(decodeLogArgs(result.records[0].find(({ key }) => key === 'args').value), args);
});

test('preserves empty quoted values and equals signs in bare values', () => {
  assert.deepEqual(parseOpenCodeLog('message="" arg=a=b\n'), {
    records: [[{ key: 'message', value: '', quoted: true }, { key: 'arg', value: 'a=b', quoted: false }]],
  });
});

for (const [label, input] of [
  ['CR', 'a=private\r\n'],
  ['missing final LF', 'a=private'],
  ['double space', 'a=private  b=value\n'],
  ['trailing space', 'a=private \n'],
  ['unknown escape', 'a="private\\n"\n'],
  ['unterminated quote', 'a="private\n'],
  ['duplicate key', 'a=private a=again\n'],
  ['digit in key', 'a1=private\n'],
  ['empty line', 'a=private\n\n'],
  ['quote in a bare value', 'a=pri"vate\n'],
  ['backslash in a bare value', 'a=pri\\vate\n'],
  ['tab separator', 'a=private\tb=value\n'],
  ['leading space', ' a=private\n'],
  ['empty bare value', 'a=\n'],
  ['adjacent fields without a separator', 'a="private"b=value\n'],
  ['empty input', ''],
]) {
  test('rejects ' + label + ' with only a fixed error code', () => {
    assert.deepEqual(parseOpenCodeLog(input), { error: 'log-malformed' });
  });
}

test('decodes only a JSON array of strings', () => {
  assert.deepEqual(decodeLogArgs('[]'), []);
  for (const value of ['not json', '"run"', '{}', '["run",null]', '["run",0]', '[["run"]]', ['[]'], null]) {
    assert.equal(decodeLogArgs(value), null);
  }
});

const stub = fileURLToPath(new URL('./fixtures/host-tool-opencode/fake-opencode.mjs', import.meta.url));

test('a database-backed fake turn appends native-shaped records and an independent host witness', async () => {
  const tree = makeTempTree('opencode-log-case-');
  const dataRoot = makeTempTree('opencode-log-data-');
  const log = path.join(dataRoot, 'opencode', 'log', 'opencode.log');
  const qualify = (sessionId) => qualifyOpenCode({
    dataRoot, test: { stub, tree, version: '2.4.5', database: true, nativeLog: true, sessionId },
  });
  const first = await qualify('ses_log_first');
  assert.equal(first.verdict.qualified, true, first.verdict.error);
  assert.equal(first.verdict.quiet, true);

  const firstText = await readFile(log, 'utf8');
  const records = readRecords(firstText);
  const starts = records.filter(({ message }) => message === 'cli starting');
  const serve = ['serve', '--stdio', '--port', '0'];
  assert.deepEqual(starts.map((entry) => decodeLogArgs(entry.args)), [
    ['--version'],
    ['run', '--standalone', '--format', 'json', '--model', 'plan84/probe', 'Run the rehearsal tool.'],
    serve,
  ]);
  assert.equal(new Set(starts.map(({ run }) => run)).size, 3);
  for (const { role, run } of starts) {
    assert.equal(role, 'cli');
    assert.match(run, /^[0-9a-f]{8}$/);
  }
  const server = records.slice(3);
  assert.ok(server.every(({ run }) => run === starts[2].run));
  assert.deepEqual(server.slice(0, 2).map(({ message }) => message),
    ['database schema bootstrap started', 'database schema bootstrap completed']);
  const signatures = new Set(parseOpenCodeLog(firstText).records.map((fields) =>
    fields.map(({ key }) => key).join(' ')));
  assert.deepEqual(signatures, new Set(catalogue.map(([, fields]) =>
    [...headerFields, ...fields].map(([key]) => key).join(' '))));
  const events = server.filter(({ message }) => message === 'event');
  assert.deepEqual(events.map((event) => event['event.type']),
    ['provider.updated', 'model.updated', 'agent.updated', 'command.updated']);
  for (const event of events) {
    assert.equal(event['event.data'], '{}');
    assert.equal(event['event.created'], String(Date.parse(event.timestamp)));
    assert.match(event['event.id'], /^evt_[0-9a-f]{12}[A-Za-z0-9]{14}$/);
  }

  const witnesses = await readFile(path.join(first.root, 'capture', 'pids.jsonl'), 'utf8');
  const hosts = witnesses.trimEnd().split('\n').map((line) => JSON.parse(line))
    .filter(({ role }) => role === 'host');
  assert.equal(hosts.length, 1);
  assert.ok(Number.isInteger(hosts[0].pid) && hosts[0].pid > 0);
  assert.deepEqual(hosts[0].argv.slice(-4), serve);
  assert.throws(() => process.kill(hosts[0].pid, 0), { code: 'ESRCH' });

  const second = await qualify('ses_log_second');
  assert.equal(second.verdict.qualified, true, second.verdict.error);
  const after = await readFile(log, 'utf8');
  assert.ok(after.startsWith(firstText));
  const appended = readRecords(after.slice(firstText.length));
  assert.equal(appended.filter(({ message }) => message === 'cli starting').length, 3);
  assert.ok(appended.every(({ message }) => !message?.startsWith('database schema bootstrap')));
});

function readRecords(text) {
  const { records, error } = parseOpenCodeLog(text);
  assert.equal(error, undefined);
  return records.map((fields) => Object.fromEntries(fields.map(({ key, value }) => [key, value])));
}
