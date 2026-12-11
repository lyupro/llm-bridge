/** Verifies the Plan_85 probe's byte evidence, privacy, and opt-in boundary without spending quota. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { judgeProbe } from '../../scripts/release-check/subscription-loopback-analysis.mjs';
import { main } from '../../scripts/release-check/subscription-loopback-probe.mjs';
import { toolOutputsFromRequest } from '../../src/home/lib/runner/responses-request-decoder.mjs';
import { runSandboxArgs } from '../../src/home/lib/runner/sandbox-flags.mjs';

const fixture = Buffer.from('Fixture 雪 "quote"\\path\tfirst\nprivate middle line\nlast line\n', 'utf8');
const command = 'git show HEAD:fixture.txt';
const witness = { bytes: fixture, command: `shell -c "${command}"`, exitCode: 0, status: 'completed' };
const callId = 'private-call-id';
const call = { callId, name: 'exec_command', args: { cmd: command } };
const requiredHeaders = 'Wall time: 0.012 seconds\nProcess exited with code 0';
const headers = `Chunk ID: private-chunk\n${requiredHeaders}\nOriginal token count: 15`;
const item = (payload = fixture, wrapper = headers) => ({
  shape: 'string', callId, bytes: Buffer.concat([Buffer.from(`${wrapper}\nOutput:\n`, 'utf8'), payload]),
});
const request = (overrides = {}) => ({
  seq: 1, phase: 'request', method: 'POST', path: '/responses', bodyBytes: 512, contentEncoding: 'identity',
  decoded: { ok: true, reason: null }, previousResponseId: false, items: [], calls: [], itemTypes: {}, ...overrides,
});
const callRequest = (overrides = {}) => request({ calls: [call], itemTypes: { function_call: 1 }, ...overrides });
const continuation = (overrides = {}) => request({
  seq: 2, items: [item()], itemTypes: { function_call_output: 1 }, ...overrides,
});
const response = (overrides = {}) => ({
  seq: 2, phase: 'response', upstreamStatus: 200, completed: true, reason: 'client-aborted', ...overrides,
});
const judge = (overrides = {}) => judgeProbe({
  observations: [callRequest(), continuation(), response()], witnesses: [witness],
  turnCompleted: true, codexExit: 0, timedOut: false, ...overrides,
});

test('joins the direct call to its exact wrapped output despite an auxiliary GET and client abort', () => {
  const auxiliary = request({
    seq: 0, method: 'GET', path: '/models', bodyBytes: 0, auxiliary: true, decoded: { ok: true, reason: 'no-body' },
  });
  const result = judge({ observations: [auxiliary, response({ seq: 0, upstreamStatus: 404, completed: false }),
    callRequest(), continuation(), response()] });
  assert.equal(result.outcome, 'pass');
  assert.equal(result.reason, 'direct-result-joined');
  assert.equal(result.witness.count, 1);
  assert.equal(result.witness.commands[0].bytes, fixture.length);
  assert.deepEqual(result.requests.map(({ isContinuation, carriesJoinedCall }) => [isContinuation, carriesJoinedCall]),
    [[false, false], [false, true], [true, false]]);
  const [, , entry] = result.requests;
  assert.deepEqual(entry.response, response());
  assert.equal(entry.headerLines, 4);
  assert.equal(entry.payloadMatch, true);
  assert.deepEqual(result.requests[1].calls, [{ name: 'exec_command', argsKeys: ['cmd'], otherArgsKeys: 0 }]);
});

test('joins a command array and accepts replay of the same call ID and the minimal wrapper', () => {
  const arrayCall = { ...call, args: { cmd: ['  git', 'show', 'HEAD:fixture.txt  '] } };
  const result = judge({ observations: [callRequest({ calls: [arrayCall] }), continuation({
    calls: [call], items: [item(fixture, requiredHeaders)],
  }), response()] });
  assert.equal(result.outcome, 'pass');
  assert.equal(result.requests[1].carriesJoinedCall, true);
  assert.equal(result.requests[1].headerLines, 2);
});

test('ignores auxiliary requests during validation and candidate selection', () => {
  const auxiliary = continuation({
    seq: 0, method: 'GET', auxiliary: true, decoded: { ok: false, reason: 'json-invalid' },
    previousResponseId: true, calls: [{ ...call, callId: 'auxiliary-private-id' }],
  });
  assert.equal(judge({ observations: [auxiliary, callRequest(), continuation(), response()] }).outcome, 'pass');
});

test('reports Code Mode when only custom tool output carries the fixture', () => {
  const output = { type: 'custom_tool_call_output', call_id: callId, output: item().bytes.toString('utf8') };
  const custom = toolOutputsFromRequest({ input: [output] });
  for (const observations of [
    [continuation(custom), response()],
    [callRequest(), continuation(custom), response()],
    [request({ itemTypes: { custom_tool_call: 1 } })],
  ]) {
    const result = judge({ observations });
    assert.equal(result.reason, 'code-mode-route');
    assert.equal(result.outcome, 'fail');
  }
});

test('rejects a changed byte, middle elision, repeated payload and trailing byte changes', () => {
  const changed = Buffer.from(fixture);
  changed[0] ^= 1;
  const elided = Buffer.from(fixture.toString('utf8').replace('private middle line', '...'), 'utf8');
  for (const payload of [changed, elided, Buffer.concat([fixture, fixture]), fixture.subarray(0, -1)]) {
    const result = judge({ observations: [callRequest(), continuation({ items: [item(payload)] }), response()] });
    assert.equal(result.outcome, 'fail');
    assert.equal(result.reason, 'payload-mismatch');
    assert.equal(result.requests[1].payloadMatch, false);
  }
});

test('requires a string with known wrapper headers in the Codex 0.175 order', () => {
  for (const invalid of [
    item(fixture, `${headers}\nprivate unknown header`),
    item(fixture, headers.replace('Wall time: 0.012 seconds\n', '')),
    item(fixture, headers.replace('Process exited with code 0\n', '')),
    item(fixture, headers.replace('code 0', 'code 1')),
    item(fixture, 'Process exited with code 0\nWall time: 0.012 seconds'),
    { ...item(), shape: 'parts' },
    { callId, shape: 'unsupported' },
    { callId, shape: 'string', bytes: fixture },
  ]) {
    const result = judge({ observations: [callRequest(), continuation({ items: [invalid] }), response()] });
    assert.equal(result.outcome, 'fail');
    assert.equal(result.reason, 'wrapper-unknown');
    assert.equal(result.requests[1].payloadMatch, false);
  }
});

test('uses the lowest sequence carrying the joined result even when a replay completed', () => {
  const result = judge({ observations: [callRequest(), continuation({ seq: 3 }), response({ seq: 3 }),
    continuation(), response({ completed: false })] });
  assert.equal(result.reason, 'continuation-incomplete');
  assert.equal(result.requests[1].isContinuation, false);
  assert.equal(result.requests[2].isContinuation, true);
});

test('rejects duplicate response sequences before joining, regardless of observation order', () => {
  const completed = response();
  const incomplete = response({ completed: false });
  for (const responses of [[incomplete, completed], [completed, incomplete]]) {
    const result = judge({ observations: [callRequest(), continuation(), ...responses] });
    assert.equal(result.outcome, 'inconclusive');
    assert.equal(result.reason, 'ambiguous-responses');
    assert.ok(result.requests.every(({ response, isContinuation }) => response === null && !isContinuation));
  }
});

test('rejects an orphan response sequence even when a complete continuation could otherwise join', () => {
  const result = judge({ observations: [callRequest(), continuation(), response(), response({ seq: 3 })] });
  assert.equal(result.outcome, 'inconclusive');
  assert.equal(result.reason, 'ambiguous-responses');
});

test('keeps D48 inspection diagnostics on a matched response without persisting wire data', () => {
  const inspection = { coding: 'zstd', frames: 3, inspection: 'ok' };
  const observed = response({
    inspection: { ...inspection, headers: 'private inspection headers' },
    id: 'private response id', body: 'private response body', headers: 'private response headers',
  });
  const result = judge({ observations: [callRequest(), continuation(), observed] });
  assert.equal(result.outcome, 'pass');
  assert.deepEqual(result.requests[1].response, response({ inspection }));
});

const refusers = [
  ['previous-response-id', { observations: [callRequest(), continuation({ previousResponseId: true }), response()] }],
  ['websocket-refused', {
    // The observer assigns the upgrade request's sequence to its refusal response (D48).
    observations: [request({ decoded: { ok: false, reason: 'websocket-refused' }, items: [] }),
      response({ seq: 1, reason: 'websocket-refused', upstreamStatus: null })],
    codexExit: 1,
  }],
  ['continuation-incomplete', { observations: [callRequest(), continuation(), response({ upstreamStatus: 429 })] }],
  ['continuation-incomplete', { observations: [callRequest(), continuation(), response({ seq: 1 })] }],
  ['continuation-incomplete', { observations: [callRequest(), continuation(), response({ completed: false })] }],
  ['decode-failed', { observations: [callRequest(), continuation(), response(),
    request({ seq: 3, decoded: { ok: false, reason: 'json-invalid' } })] }],
  ['timeout', { timedOut: true, codexExit: null, turnCompleted: false }],
  ['codex-exit', { codexExit: 1 }],
  ['turn-incomplete', { turnCompleted: false }],
  ['direct-call-missing', { observations: [] }],
  ['direct-call-missing', { observations: [callRequest({ calls: [{ ...call, name: 'other' }] }), continuation(), response()] }],
  ['direct-call-missing', { observations: [callRequest({ calls: [{ ...call, args: { cmd: `echo ${command}` } }] }), continuation(), response()] }],
  ['result-missing', { observations: [callRequest(), continuation({ items: [] }), response()] }],
  ['result-missing', { observations: [callRequest(), continuation({ items: [{ ...item(), callId: 'wrong-private-id' }] }), response()] }],
  ['witness-missing', { witnesses: [] }],
  ['witness-missing', { witnesses: [{ ...witness, exitCode: 1 }] }],
  ['witness-missing', { witnesses: [{ ...witness, bytes: null }] }],
  ['witness-missing', { witnesses: [{ ...witness, status: 'failed', exitCode: null }] }],
  ['witness-missing', { witnesses: [{ ...witness, status: 'failed' }] }],
  ['witness-missing', { witnesses: [{ ...witness, command: 'git status' }] }],
];

test('reports fixed failure reasons for missing or failed proof', () => {
  for (const [reason, overrides] of refusers) {
    const result = judge(overrides);
    assert.equal(result.outcome, 'fail', reason);
    assert.equal(result.reason, reason);
  }
});

test('several matching witnesses or distinct matching call IDs make the binding inconclusive', () => {
  const twoWitnesses = judge({ witnesses: [witness, { ...witness, bytes: Buffer.from('different output', 'utf8') }] });
  assert.equal(twoWitnesses.outcome, 'inconclusive');
  assert.equal(twoWitnesses.reason, 'ambiguous-witnesses');
  assert.equal(judge({ witnesses: [witness, { ...witness, command: 'git status' }] }).outcome, 'pass');

  const twoCalls = judge({ observations: [callRequest(), callRequest({ seq: 3, calls: [
    { ...call, callId: 'second-private-id' },
  ] }), continuation(), response()] });
  assert.equal(twoCalls.outcome, 'inconclusive');
  assert.equal(twoCalls.reason, 'ambiguous-calls');
});

test('keeps fixture, payload, wrapper, call IDs, commands and arbitrary targets out of serialized evidence', () => {
  const bytes = Buffer.concat([fixture, Buffer.from('private witness trailer', 'utf8')]);
  const output = item(bytes);
  const result = judge({
    witnesses: [{ ...witness, bytes }, { ...witness, status: 'private unrecognized status' }],
    observations: [callRequest({ path: `/responses/${callId}` }), continuation({ items: [output] }), response()],
  });
  assert.equal(result.outcome, 'pass');
  const serialized = JSON.stringify(result);
  for (const raw of [fixture, bytes, output.bytes]) {
    assert.ok(!serialized.includes(JSON.stringify(raw.toString('utf8')).slice(1, -1)));
  }
  assert.doesNotMatch(serialized, /private (?:middle line|witness trailer|unrecognized status)|private-chunk|private-call-id/);
  assert.ok(!serialized.includes(command));
  assert.equal(result.requests[0].path, null);
});

const modelFlags = ['--model', 'test-model'];
const upstreamFlags = ['--upstream', 'https://example.invalid/backend'];
const rehearsalFlags = ['--upstream-insecure-loopback', '--upstream', 'http://127.0.0.1:12345'];
const validFlags = [...modelFlags, ...upstreamFlags, '--attempt-dir', 'mock probe attempt'];

test('malformed arguments refuse with usage before any setup or spawn', async () => {
  const unexpected = () => assert.fail('refusal started setup or spawned');
  for (const argv of [
    modelFlags, upstreamFlags, [...modelFlags, '--upstream', 'http://example.invalid'],
    [...upstreamFlags, '--model', 'bad%model'], [...upstreamFlags, '--model', 'bad"model'],
    [...modelFlags, '--upstream', 'https://user:private@example.invalid'],
    [...modelFlags, ...upstreamFlags, '--attempt-dir', 'unsafe%path'],
    [...modelFlags, ...upstreamFlags, '--attempt-dir'], [...modelFlags, ...upstreamFlags, ...modelFlags],
    [...modelFlags, ...rehearsalFlags.slice(1)],
    [...modelFlags, '--upstream-insecure-loopback', '--upstream', 'http://localhost:12345'],
    [...modelFlags, '--upstream-insecure-loopback', '--upstream', 'http://127.0.0.1.example.invalid:12345'],
    [...modelFlags, '--upstream-insecure-loopback', '--upstream', 'http://127.0.0.1'],
    [...modelFlags, ...rehearsalFlags, '--upstream-insecure-loopback'],
  ]) {
    const errors = [];
    assert.equal(await main(argv, {
      fs: { mkdir: unexpected, mkdtemp: unexpected }, spawn: unexpected, runGit: unexpected, captureVersion: unexpected,
      stderr: (line) => errors.push(line), stdout: unexpected,
    }), 2);
    assert.deepEqual(errors, [
      'Usage: npm run release-check:subscription-loopback -- --model <id> --upstream <base url> [--attempt-dir <path>] [--upstream-insecure-loopback]',
    ]);
  }
});

function fakeProbe({ timeOut = false, existingRecord = false, upstream = upstreamFlags[1] } = {}) {
  const calls = [];
  const stdout = [];
  const stderr = [];
  const gitCalls = [];
  let fixtureText;
  let spawnCall;
  let stdin = '';
  let record;
  let stoppedChild;
  let onObservation;
  const deps = {
    fs: {
      async mkdir(dir) { calls.push(['mkdir', path.basename(dir)]); },
      async writeFile(file, data) {
        assert.equal(path.basename(file), 'fixture.txt');
        fixtureText = data;
      },
      async open(file, flags) {
        assert.equal(path.basename(file), 'record.tmp');
        assert.equal(flags, 'wx');
        return {
          async writeFile(data, encoding) {
            assert.equal(encoding, 'utf8');
            record = JSON.parse(data);
          },
          async close() {},
        };
      },
      async lstat() {
        if (existingRecord) return {};
        throw Object.assign(new Error('private I/O diagnostic'), { code: 'ENOENT' });
      },
      async rename(from, to) { calls.push(['rename', path.basename(from), path.basename(to)]); },
      async unlink(file) { calls.push(['unlink', path.basename(file)]); },
      async rm(repo) { calls.push(['remove', path.basename(repo)]); },
    },
    runGit(command, args) {
      gitCalls.push([command, ...args]);
      return { status: 0 };
    },
    async captureVersion() { return { status: 0, stdout: 'private version banner\ncodex-cli 0.175.0\n' }; },
    async startObserver(options) {
      assert.equal(options.upstreamBase, upstream);
      onObservation = options.onObservation;
      return { port: 43210, async close() {
        calls.push(['observer-close']);
        if (!timeOut) onObservation(response());
      } };
    },
    spawn(command, args, options) {
      spawnCall = { command, args, options };
      const child = Object.assign(new EventEmitter(), { pid: 123, stdin: new PassThrough(), stdout: new PassThrough() });
      child.stdin.setEncoding('utf8');
      child.stdin.on('data', (data) => { stdin += data; });
      child.stdin.on('end', () => {
        if (timeOut) return;
        const output = JSON.stringify({ type: 'item.completed', item: {
          type: 'command_execution', command: witness.command, aggregated_output: fixtureText, exit_code: 0, status: 'completed',
        } });
        const bytes = Buffer.from(output, 'utf8');
        const multibyte = bytes.indexOf(Buffer.from('雪', 'utf8'));
        child.stdout.write(bytes.subarray(0, multibyte + 1));
        child.emit('exit', 0);
        child.stdout.write(bytes.subarray(multibyte + 1));
        child.stdout.end('\n{"type":"turn.completed"}');
        onObservation(callRequest());
        onObservation(continuation({ items: [item(Buffer.from(fixtureText, 'utf8'))] }));
        child.emit('close', 0);
      });
      return child;
    },
    stopCodex(child) { stoppedChild = child.pid; child.emit('close', null); },
    timeoutMs: timeOut ? 1 : 5_000,
    now: () => 0,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  };
  return {
    deps, calls, stdout, stderr, gitCalls,
    get stdin() { return stdin; },
    get spawnCall() { return spawnCall; },
    get record() { return record; },
    get stoppedChild() { return stoppedChild; },
  };
}

test('mocked driver closes the observer, publishes only redacted evidence, then removes the fixture repo', async () => {
  const probe = fakeProbe();
  assert.equal(await main(validFlags, probe.deps), 0);
  assert.deepEqual(probe.calls, [
    ['mkdir', 'mock probe attempt'], ['mkdir', 'repo'], ['observer-close'],
    ['rename', 'record.tmp', 'record.json'], ['remove', 'repo'],
  ]);
  assert.deepEqual(probe.gitCalls[2].slice(0, 6), ['git', '-c', 'user.name=probe', '-c', 'user.email=probe@invalid', 'commit']);
  const { args, options } = probe.spawnCall;
  assert.match(args.join(' '), /exec --json --ignore-user-config --sandbox read-only/);
  assert.match(args.join(' '), /--ephemeral/);
  assert.match(args.join(' '), /model_providers.llmbridgeprobe.base_url=http:\/\/127\.0\.0\.1:43210/);
  assert.ok(args.join(' ').includes(runSandboxArgs().join(' ')));
  assert.ok(args.join(' ').includes("-c features.code_mode.direct_only_tool_namespaces=['functions']"));
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
  assert.equal(options.shell, undefined);
  assert.equal(options.env, undefined);
  assert.equal(probe.stdin, 'Use the exec_command tool directly (not a script) to run exactly git show HEAD:fixture.txt once. Run no other command, then answer with the single word DONE.\n');
  assert.equal(probe.record.codexVersion, 'codex-cli 0.175.0');
  assert.equal(probe.record.startedAt, '1970-01-01T00:00:00.000Z');
  assert.equal(probe.record.finishedAt, '1970-01-01T00:00:00.000Z');
  assert.equal(probe.record.turnCompleted, true);
  assert.equal(probe.record.outcome, 'pass');
  assert.equal(probe.stdout.length, 1);
  assert.match(probe.stdout[0], /^outcome=pass reason=direct-result-joined record=.*record\.json$/);
  assert.deepEqual(probe.stderr, []);
  assert.doesNotMatch(JSON.stringify(probe.record), /Fixture 01|private-call-id|private version banner|git show HEAD:fixture\.txt/);
});

test('the rehearsal flag forwards the explicit HTTP loopback base to the observer', async () => {
  const probe = fakeProbe({ upstream: rehearsalFlags[2] });
  assert.equal(await main([...modelFlags, ...rehearsalFlags, '--attempt-dir', 'mock probe attempt'], probe.deps), 0);
});

test('mocked driver stops the Codex tree on timeout and records the timeout', async () => {
  const probe = fakeProbe({ timeOut: true });
  assert.equal(await main(validFlags, probe.deps), 1);
  assert.equal(probe.stoppedChild, 123);
  assert.equal(probe.record.timedOut, true);
  assert.equal(probe.record.reason, 'timeout');
});

test('mocked driver preserves an existing record and cleans up its own temporary file', async () => {
  const probe = fakeProbe({ existingRecord: true });
  assert.equal(await main(validFlags, probe.deps), 1);
  assert.deepEqual(probe.calls.slice(-2), [['unlink', 'record.tmp'], ['remove', 'repo']]);
  assert.equal(probe.calls.some(([operation]) => operation === 'rename'), false);
  assert.deepEqual(probe.stdout, ['outcome=fail reason=record-io record=-']);
});
