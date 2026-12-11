/** Verifies the Plan_85 probe's byte evidence, privacy, and opt-in boundary without spending quota. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { judgeProbe } from '../../scripts/release-check/subscription-loopback-analysis.mjs';
import { main } from '../../scripts/release-check/subscription-loopback-probe.mjs';

const fixture = Buffer.from('Fixture 雪 "quote"\\path\tfirst\nprivate middle line\nlast line\n', 'utf8');
const witness = { bytes: fixture, exitCode: 0, status: 'completed' };
const callId = 'private-call-id';
const item = (bytes = fixture) => ({ shape: 'string', callId, bytes });
const request = (overrides = {}) => ({
  seq: 1, method: 'POST', path: '/responses', bodyBytes: 512, contentEncoding: 'identity',
  decoded: { ok: true, reason: null }, previousResponseId: false, items: [item()], ...overrides,
});
const response = (overrides = {}) => ({ seq: 1, phase: 'response', upstreamStatus: 200, reason: null, ...overrides });
const judge = (overrides = {}) => judgeProbe({
  observations: [request(), response()], witnesses: [witness], fixtureBytes: fixture,
  turnCompleted: true, codexExit: 0, timedOut: false, ...overrides,
});

test('passes when the response paired by sequence completed and the witness matches exactly', () => {
  const result = judge();
  const [entry] = result.requests;
  assert.equal(result.outcome, 'pass');
  assert.equal(result.witness.count, 1);
  assert.equal(result.witness.commands[0].sha256, entry.items[0].sha256);
  assert.deepEqual(entry.response, response());
  assert.deepEqual(entry.items[0].witnessMatches, [{
    exactMatch: true, containsWitness: true, prefixBytes: 0, suffixBytes: 0,
  }]);
  assert.equal(entry.items[0].containsFixture, true);
});

test('passes wrapped output and measures the wrapper in UTF-8 bytes', () => {
  const prefix = Buffer.from('résultat 雪\n', 'utf8');
  const suffix = Buffer.from('\népilogue', 'utf8');
  const output = Buffer.concat([prefix, fixture, suffix]);
  const result = judge({ observations: [request({ items: [item(output)] }), response()] });
  assert.equal(result.outcome, 'pass');
  assert.deepEqual(result.requests[0].items[0].witnessMatches, [{
    exactMatch: false, containsWitness: true, prefixBytes: prefix.length, suffixBytes: suffix.length,
  }]);
});

test('refuses elision, repeated occurrences, and unsupported output shapes', () => {
  for (const candidate of [
    item(Buffer.from('Fixture 雪 "quote"\\path\tfirst\n...\nlast line\n', 'utf8')),
    item(Buffer.concat([fixture, fixture])),
    { shape: 'unsupported', callId },
  ]) {
    const result = judge({ observations: [request({ items: [candidate] }), response()] });
    assert.equal(result.reason, 'witness-not-in-request');
    assert.equal(result.outcome, 'fail');
    assert.equal(result.requests[0].items[0].containsFixture, false);
  }
});

test('overlapping occurrences are ambiguous within an item', () => {
  const result = judge({
    witnesses: [{ ...witness, bytes: Buffer.from('aba', 'utf8') }],
    observations: [request({ items: [item(Buffer.from('ababa', 'utf8'))] }), response()],
  });
  assert.equal(result.reason, 'witness-not-in-request');
});

const refusers = [
  ['previous-response-id', { observations: [request({ previousResponseId: true }), response()] }],
  ['websocket-refused', {
    observations: [request({ decoded: { ok: false, reason: 'websocket-refused' }, items: [] }),
      response({ reason: 'websocket-refused', upstreamStatus: null })],
    codexExit: 1,
  }],
  ['upstream-status', { observations: [request(), response({ upstreamStatus: 429 })] }],
  ['upstream-status', { observations: [request(), response({ reason: 'response-aborted' })] }],
  ['upstream-status', { observations: [request(), response({ seq: 2 })] }],
  ['decode-failed', { observations: [request(), response(),
    request({ seq: 2, decoded: { ok: false, reason: 'json-invalid' }, items: [] })] }],
  ['timeout', { timedOut: true, codexExit: null, turnCompleted: false }],
  ['codex-exit', { codexExit: 1 }],
  ['turn-incomplete', { turnCompleted: false }],
  ['no-requests', { observations: [] }],
  ['witness-missing', { witnesses: [] }],
  ['witness-missing', { witnesses: [{ ...witness, exitCode: 1 }] }],
  ['witness-missing', { witnesses: [{ ...witness, bytes: null }] }],
];

test('reports fixed failure reasons for missing or failed proof', () => {
  for (const [reason, overrides] of refusers) {
    const result = judge(overrides);
    assert.equal(result.outcome, 'fail', reason);
    assert.equal(result.reason, reason);
  }
});

test('several witnesses or candidate items make the binding inconclusive', () => {
  const twoWitnesses = judge({ witnesses: [witness, { ...witness, bytes: Buffer.from('other command', 'utf8') }] });
  assert.equal(twoWitnesses.outcome, 'inconclusive');
  assert.equal(twoWitnesses.reason, 'ambiguous-witnesses');
  assert.deepEqual(twoWitnesses.requests[0].items[0].witnessMatches.map(({ exactMatch }) => exactMatch), [true, false]);

  for (const observations of [
    [request({ items: [item(), { ...item(), callId: 'second-private-id' }] }), response()],
    [request(), response(), request({ seq: 2 }), response({ seq: 2 })],
  ]) {
    const result = judge({ observations });
    assert.equal(result.outcome, 'inconclusive');
    assert.equal(result.reason, 'ambiguous-tool-outputs');
  }
});

test('keeps fixture, witness, tool output, call IDs and arbitrary request targets out of serialized evidence', () => {
  const bytes = Buffer.concat([fixture, Buffer.from('private witness trailer', 'utf8')]);
  const output = Buffer.concat([Buffer.from('private tool wrapper', 'utf8'), bytes]);
  const result = judge({
    witnesses: [{ ...witness, bytes, status: 'private unrecognized status' }],
    observations: [request({ path: `/responses/${callId}`, items: [item(output)] }), response()],
  });
  const serialized = JSON.stringify(result);
  for (const raw of [fixture, bytes, output]) assert.ok(!serialized.includes(JSON.stringify(raw.toString('utf8')).slice(1, -1)));
  assert.doesNotMatch(serialized, /private (?:middle line|witness trailer|tool wrapper|unrecognized status)|private-call-id/);
  assert.equal(result.requests[0].items[0].containsFixture, true);
  assert.equal(result.requests[0].path, null);
});

const modelFlags = ['--model', 'test-model'];
const upstreamFlags = ['--upstream', 'https://example.invalid/backend'];
const validFlags = [...modelFlags, ...upstreamFlags, '--attempt-dir', 'mock probe attempt'];

test('malformed arguments refuse with usage before any setup or spawn', async () => {
  const unexpected = () => assert.fail('refusal started setup or spawned');
  for (const argv of [
    modelFlags, upstreamFlags, [...modelFlags, '--upstream', 'http://example.invalid'],
    [...upstreamFlags, '--model', 'bad%model'], [...upstreamFlags, '--model', 'bad"model'],
    [...modelFlags, '--upstream', 'https://user:private@example.invalid'],
    [...modelFlags, ...upstreamFlags, '--attempt-dir', 'unsafe%path'],
    [...modelFlags, ...upstreamFlags, '--attempt-dir'], [...modelFlags, ...upstreamFlags, ...modelFlags],
  ]) {
    const errors = [];
    assert.equal(await main(argv, {
      fs: { mkdir: unexpected, mkdtemp: unexpected }, spawn: unexpected, runGit: unexpected, captureVersion: unexpected,
      stderr: (line) => errors.push(line), stdout: unexpected,
    }), 2);
    assert.deepEqual(errors, [
      'Usage: npm run release-check:subscription-loopback -- --model <id> --upstream <https base url> [--attempt-dir <path>]',
    ]);
  }
});

function fakeProbe({ timeOut = false, existingRecord = false } = {}) {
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
      assert.equal(options.upstreamBase, upstreamFlags[1]);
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
          type: 'command_execution', aggregated_output: fixtureText, exit_code: 0, status: 'completed',
        } });
        const bytes = Buffer.from(output, 'utf8');
        const multibyte = bytes.indexOf(Buffer.from('雪', 'utf8'));
        child.stdout.write(bytes.subarray(0, multibyte + 1));
        child.emit('exit', 0);
        child.stdout.write(bytes.subarray(multibyte + 1));
        child.stdout.end('\n{"type":"turn.completed"}');
        onObservation(request({ items: [item(Buffer.from(fixtureText, 'utf8'))] }));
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
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
  assert.equal(options.shell, undefined);
  assert.equal(options.env, undefined);
  assert.equal(probe.stdin, 'Run exactly git show HEAD:fixture.txt once with no other command, then answer with the single word DONE.\n');
  assert.equal(probe.record.codexVersion, 'codex-cli 0.175.0');
  assert.equal(probe.record.startedAt, '1970-01-01T00:00:00.000Z');
  assert.equal(probe.record.finishedAt, '1970-01-01T00:00:00.000Z');
  assert.equal(probe.record.turnCompleted, true);
  assert.equal(probe.record.outcome, 'pass');
  assert.equal(probe.stdout.length, 1);
  assert.match(probe.stdout[0], /^outcome=pass reason=witness-in-request record=.*record\.json$/);
  assert.deepEqual(probe.stderr, []);
  assert.doesNotMatch(JSON.stringify(probe.record), /Fixture 01|private-call-id|private version banner/);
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
