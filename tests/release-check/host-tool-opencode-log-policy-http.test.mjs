import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { before, test } from 'node:test';
import { openCodeLogValidator } from '../../scripts/release-check/host-tool-opencode-log-policy.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { appendCliStart, appendServerRecords } from './fixtures/host-tool-opencode/fake-opencode-log.mjs';

const LOG_PATH = 'log/opencode.log';
const SERVE_ARGS = ['serve', '--stdio', '--port', '0'];
let evidence;
let suffix;
let serverRun;
let cliRun;
let response;

before(async () => {
  const root = makeTempTree('opencode-log-policy-http-');
  const caseRoots = {
    project: path.join(root, 'case project'),
    home: path.join(root, 'home'),
    configDir: path.join(root, 'config', 'opencode'),
  };
  const pluginDir = path.join(root, 'plugin space');
  const systemRoot = path.join(root, 'ProgramData');
  const pluginFile = path.join(pluginDir, 'index.js');
  await Promise.all([...Object.values(caseRoots), pluginDir, systemRoot]
    .map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(pluginFile, '', 'utf8');
  evidence = {
    logPath: LOG_PATH,
    launches: { version: ['--version'], run: ['run', '--model', 'test/model', 'Case prompt'] },
    hostWitnesses: [{ pid: 1234, argv: ['opencode', ...SERVE_ARGS] }],
    caseRoots, pluginDir, moduleRoots: [pluginDir], systemRoots: [systemRoot],
    window: { startMs: Date.now() - 2_000, endMs: 0 },
    allowBootstrap: false,
  };
  const dataHome = path.join(root, 'guarded-data');
  const saved = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataHome;
  try {
    await appendCliStart(evidence.launches.version);
    cliRun = await appendCliStart(evidence.launches.run);
    serverRun = await appendCliStart(SERVE_ARGS);
    await appendServerRecords(serverRun, {
      project: caseRoots.project,
      home: caseRoots.home,
      configFile: path.join(caseRoots.configDir, 'opencode.json'),
      pluginDir,
      systemRoots: evidence.systemRoots,
      moduleFiles: [pluginFile],
      bootstrapped: false,
    });
    suffix = await readFile(path.join(dataHome, 'opencode', LOG_PATH), 'utf8');
  } finally {
    if (saved === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = saved;
  }
  evidence.window.endMs = Date.now() + 2_000;
  const timestamp = new Date(evidence.window.startMs).toISOString();
  response = `timestamp=${timestamp} level=INFO run=${serverRun} message="Sent HTTP response"`
    + ' http.span=1 role=server http.method=GET http.url=/api/event http.status=200';
});

function insertResponse(row, index) {
  const lines = suffix.split('\n');
  lines.splice(index, 0, row);
  return lines.join('\n');
}

test('accepts a valid suffix without an HTTP response', () => {
  assert.equal(openCodeLogValidator(evidence)(LOG_PATH, suffix), true);
});

test('accepts one HTTP response immediately after server startup or at the end', () => {
  const validate = openCodeLogValidator(evidence);
  assert.equal(validate(LOG_PATH, insertResponse(response, 3)), true);
  assert.equal(validate(LOG_PATH, suffix + response + '\n'), true);
});

for (const [description, from, to] of [
  ['a POST method', 'http.method=GET', 'http.method=POST'],
  ['a query string', 'http.url=/api/event', 'http.url=/api/event?x=1'],
  ['a different endpoint', 'http.url=/api/event', 'http.url=/api/session'],
  ['a 500 status', 'http.status=200', 'http.status=500'],
  ['an extra field', 'http.status=200', 'http.status=200 extra=value'],
  ['a missing status', ' http.status=200', ''],
  ['a missing role', ' role=server', ''],
  ['a CLI role', 'role=server', 'role=cli'],
  ['fields out of wire order', 'http.span=1 role=server', 'role=server http.span=1'],
  ['a leading zero in the span', 'http.span=1', 'http.span=01'],
]) {
  test('rejects an HTTP response with ' + description, () => {
    const changed = response.replace(from, to);
    assert.notEqual(changed, response);
    assert.equal(openCodeLogValidator(evidence)(LOG_PATH, insertResponse(changed, 3)), false);
  });
}

test('rejects an HTTP response attributed to the run launch group', () => {
  const changed = response.replace(`run=${serverRun}`, `run=${cliRun}`);
  assert.notEqual(changed, response);
  assert.equal(openCodeLogValidator(evidence)(LOG_PATH, insertResponse(changed, 3)), false);
});

test('rejects an HTTP response before its server startup', () => {
  assert.equal(openCodeLogValidator(evidence)(LOG_PATH, insertResponse(response, 2)), false);
});

test('rejects two HTTP responses in one server launch group', () => {
  assert.equal(openCodeLogValidator(evidence)(LOG_PATH,
    insertResponse(response, 3) + response + '\n'), false);
});

test('rejects an HTTP response span longer than the case duration', () => {
  const elapsed = evidence.window.endMs - evidence.window.startMs;
  const changed = response.replace('http.span=1', `http.span=${elapsed + 1}`);
  assert.equal(openCodeLogValidator(evidence)(LOG_PATH, insertResponse(changed, 3)), false);
});

test('rejects an HTTP response timestamp outside the case window', () => {
  const late = new Date(evidence.window.endMs + 1).toISOString();
  const changed = response.replace(/^timestamp=\S+/u, `timestamp=${late}`);
  assert.equal(openCodeLogValidator(evidence)(LOG_PATH, insertResponse(changed, 3)), false);
});
