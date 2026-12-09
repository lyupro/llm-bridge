/** Guards the keyless installed-home probe required by Plan_85 D29 and D37. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { GIT_READ_COMMAND } from '../../cli/git-read.mjs';
import { parseJsonText } from '../../src/home/lib/json-file.mjs';
import { directoryDigest } from '../../src/home/lib/kernel-lock.mjs';
import { gitReadHandshake } from '../../src/home/lib/runner/git-read-command.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const COMMAND_ENTRY = new URL('../../src/home/lib/runner/git-read-command.mjs', import.meta.url).href;
const TRACK_RUN_CALLS = `
  export const calls = [];
  export function runGitReadCommand(request) { calls.push(request); }
`;

function installEntry(homeRoot, source) {
  const entry = path.join(homeRoot, 'lib', 'runner', 'git-read-command.mjs');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, source, 'utf8');
  return import(pathToFileURL(entry).href);
}

async function handle(argv, homeRoot, exitCode) {
  let stdout = '';
  let stderr = '';
  const status = await GIT_READ_COMMAND.handler(argv, {
    log: (message) => { stdout += `${message}\n`; },
    error: (message) => { stderr += `${message}\n`; },
  }, { homeRoot, cwd: homeRoot });
  assert.equal(status, exitCode, stdout);
  assert.equal(stderr, '');
  const [line, ...tail] = stdout.split('\n');
  assert.deepEqual(tail, ['']);
  assert.match(line, /^\{[^\r\n]*\}$/);
  return parseJsonText('git-read stdout', line);
}

test('the keyless handshake returns the installed home and both protocol versions', async () => {
  const homeRoot = makeTempTree('git-read-handshake-');
  const { calls } = await installEntry(homeRoot, `
    import { gitReadHandshake as handshake } from ${JSON.stringify(COMMAND_ENTRY)};
    export const GIT_READ_COMMAND_PROTOCOL = 1;
    ${TRACK_RUN_CALLS}
    export function gitReadHandshake(request) {
      calls.push(request);
      return handshake(request);
    }
  `);
  assert.deepEqual(await handle(['--handshake'], homeRoot, 0), {
    ok: true, outcome: 'handshake', homeRoot, homeId: directoryDigest(homeRoot), commandProtocol: 1, homeProtocol: 1,
  });
  assert.deepEqual(calls, [{ homeRoot }]);
  assert.deepEqual(fs.readdirSync(homeRoot), ['lib']);
});

test('missing and incompatible home entries fail before dispatch', async () => {
  const missingHome = makeTempTree('git-read-handshake-missing-');
  const missing = await handle(['--handshake'], missingHome, 1);
  assert.equal(missing.ok, false);
  assert.equal(missing.outcome, 'home-unavailable');
  assert.match(missing.reason, /cannot load.*Run llm-bridge update\./);

  const incompleteHome = makeTempTree('git-read-handshake-incomplete-');
  const incompleteEntry = await installEntry(incompleteHome, `
    export const GIT_READ_COMMAND_PROTOCOL = 1;
    ${TRACK_RUN_CALLS}
  `);
  const incomplete = await handle(['--handshake'], incompleteHome, 1);
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.outcome, 'home-unavailable');
  assert.match(incomplete.reason, /gitReadHandshake export.*Run llm-bridge update\./);
  assert.deepEqual(incompleteEntry.calls, []);

  const incompatibleHome = makeTempTree('git-read-handshake-incompatible-');
  const incompatibleEntry = await installEntry(incompatibleHome, `
    export const GIT_READ_COMMAND_PROTOCOL = 2;
    ${TRACK_RUN_CALLS}
    export function gitReadHandshake(request) { calls.push(request); }
  `);
  const incompatible = await handle(['--handshake'], incompatibleHome, 1);
  assert.equal(incompatible.ok, false);
  assert.equal(incompatible.outcome, 'home-unavailable');
  assert.match(incompatible.reason, /Expected Git-read command protocol 1.*Run llm-bridge update\./);
  assert.deepEqual(incompatibleEntry.calls, []);
});

test('an installed handshake that throws reports the existing home failure', async () => {
  const homeRoot = makeTempTree('git-read-handshake-throw-');
  const { calls } = await installEntry(homeRoot, `
    export const GIT_READ_COMMAND_PROTOCOL = 1;
    ${TRACK_RUN_CALLS}
    export function gitReadHandshake() { throw new Error('fixture error'); }
  `);
  assert.deepEqual(await handle(['--handshake'], homeRoot, 1), {
    ok: false, outcome: 'home-unavailable', reason: 'The installed Git-read command failed. Run llm-bridge update.',
  });
  assert.deepEqual(calls, []);
});

test('a handshake with extra arguments is a usage error before home loading', async () => {
  const homeRoot = makeTempTree('git-read-handshake-usage-');
  for (const argv of [['--handshake', 'extra'], ['--handshake', '--binding', 'x']]) {
    const result = await handle(argv, homeRoot, 2);
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'usage');
  }
});

test('git-read help lists the keyless handshake', () => {
  let stdout = '';
  const status = GIT_READ_COMMAND.help({ log: (message) => { stdout += `${message}\n`; } });
  assert.equal(status, 0);
  assert.match(stdout, /^  llm-bridge git-read --handshake$/m);
});

test('the real entry returns the home identity and rejects a missing home', () => {
  const homeRoot = makeTempTree('git-read-handshake-real-');
  const homeId = directoryDigest(homeRoot);
  assert.ok(homeId);
  assert.deepEqual(gitReadHandshake({ homeRoot }), { homeRoot, homeId, homeProtocol: 1 });
  assert.deepEqual(fs.readdirSync(homeRoot), []);
  assert.throws(() => gitReadHandshake({ homeRoot: path.join(homeRoot, 'missing') }), {
    message: 'The Git-read command home no longer exists.',
  });
});
