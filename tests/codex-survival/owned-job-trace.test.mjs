/** OW-098 D57: Exercise trace and pipe replies and qualification evidence without PowerShell. */
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { makeTempTree } from '../temp-tree.mjs';
import { JobProtocol, MAX_FRAME_BYTES } from './owned-job.mjs';
import { createQualificationRoot } from './qualification-root.mjs';
import { caseVerdict, drainAfterExit, pipeMembership, traceLinks } from './qualify-trace.mjs';

const time = (ms) => String((11_644_473_600_000n + BigInt(ms)) * 10_000n);
const helper = { pid: 40, created: time(1), status: 'alive' };
const worker = { pid: 41, created: time(2), status: 'alive' };
const leaf = { pid: 42, created: time(4), status: 'alive' };
const sample = { sampledFrom: time(18), sampledThrough: time(19) };
const trace = {
  ...sample, clock: 'utc-filetime', uncertainty: 'Resolution varies.',
  complete: true, overflow: false, portError: false, totalProcesses: 2, activeProcesses: 1, members: [worker.pid],
  entries: [
    { ...worker, seen: time(3), parentPid: helper.pid, image: 'C:\\node.exe', exited: null, exitCode: null },
    { ...leaf, seen: time(5), parentPid: worker.pid, image: 'C:\\cmd.exe', status: 'exited', exited: time(8), exitCode: 23 },
  ],
};
const pipes = {
  ...sample, stable: true,
  members: [worker, leaf].map(({ pid, created }) => ({ pid, created })),
  unknown: [43],
  groups: [[{ pid: worker.pid, handles: 2, stdout: true, stderr: false },
    { pid: leaf.pid, handles: 1, stdout: false, stderr: false }]],
};

function connect(mode = 'owner') {
  const child = Object.assign(new EventEmitter(), {
    pid: helper.pid, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    killed: false, kill() { this.killed = true; },
  });
  const protocol = new JobProtocol(child, { deadline: Date.now() + 4_000, timeoutMs: 1_000, mode });
  const send = (frame) => child.stdout.write(`${JSON.stringify(frame)}\n`);
  send({ ready: true, process: helper, compilerStarts: 1 });
  const request = async (cmd) => {
    const sent = once(child.stdin, 'data');
    const pending = protocol.request(cmd);
    const [frame] = await sent;
    const command = JSON.parse(frame);
    assert.equal(command.cmd, cmd);
    return { pending, id: command.id };
  };
  const exchange = async (cmd, result) => {
    const { pending, id } = await request(cmd);
    send({ id, result });
    assert.deepEqual(await pending, result);
  };
  return { child, protocol, request, exchange, send };
}

test('trace and pipes are owner-only, sequenced and available with a suspended, running or killed worker', async () => {
  const owner = connect();
  const observer = connect('observer');
  for (const cmd of ['trace', 'pipes']) {
    await assert.rejects(owner.protocol.request(cmd), /out of order/);
    await assert.rejects(observer.protocol.request(cmd), /out of order/);
  }
  await owner.exchange('start', worker);
  const first = await owner.request('trace');
  assert.equal(first.id, 2);
  await assert.rejects(owner.protocol.request('pipes'), /out of order/);
  owner.send({ id: first.id, result: trace });
  assert.deepEqual(await first.pending, trace);
  await owner.exchange('pipes', pipes);
  await owner.exchange('resume', null);
  await owner.exchange('trace', trace);
  await owner.exchange('pipes', pipes);
  await owner.exchange('kill', null);
  await owner.exchange('trace', trace);
  await owner.exchange('pipes', pipes);
  await owner.exchange('close', null);
  await observer.exchange('close', null);
  for (const cmd of ['trace', 'pipes']) await assert.rejects(owner.protocol.request(cmd), /out of order/);
});

test('missed entries, a count gap, overflow, and unknown pipe membership survive the wire', async () => {
  const owner = connect();
  await owner.exchange('start', worker);
  const missed = {
    pid: leaf.pid, status: 'missed', seen: time(5), created: null, parentPid: null, image: null, exited: null, exitCode: null,
  };
  await owner.exchange('trace', { ...trace, complete: false, entries: [trace.entries[0], missed] });
  await owner.exchange('trace', { ...trace, complete: false, totalProcesses: 65, overflow: true });
  await owner.exchange('trace', { ...trace, complete: false, activeProcesses: null, members: null, portError: true });
  await owner.exchange('pipes', { ...pipes, stable: false, members: [], unknown: [worker.pid, leaf.pid], groups: [] });
  await owner.exchange('close', null);
});

test('malformed telemetry and false claims of trace completeness fail closed', async () => {
  for (const [cmd, result] of [
    ['trace', { ...trace, totalProcesses: 3 }],
    ['trace', { ...trace, activeProcesses: 2 }],
    ['trace', { ...trace, members: [leaf.pid] }],
    ['trace', { ...trace, overflow: true }],
    ['trace', { ...trace, portError: true }],
    ['trace', { ...trace, sampledFrom: 18 }],
    ['trace', { ...trace, entries: [trace.entries[0], { ...trace.entries[1], exitCode: -1 }] }],
    ['trace', { ...trace, entries: [trace.entries[0], { ...trace.entries[1], pid: worker.pid }] }],
    ['pipes', { ...pipes, unknown: [leaf.pid] }],
    ['pipes', { ...pipes, groups: [[{ ...pipes.groups[0][0], pid: 43 }]] }],
    ['pipes', { ...pipes, groups: [[{ ...pipes.groups[0][0], handles: 257 }]] }],
    ['pipes', { ...pipes, groups: [[{ ...pipes.groups[0][0], stdout: 1 }]] }],
    ['pipes', { ...pipes, groups: [[pipes.groups[0][0], pipes.groups[0][0]]] }],
    ['pipes', { ...pipes, groups: [[], ...pipes.groups] }],
  ]) {
    const owner = connect();
    await owner.exchange('start', worker);
    const { pending, id } = await owner.request(cmd);
    owner.send({ id, result });
    await assert.rejects(pending, new RegExp(`invalid helper reply to ${cmd}`));
    assert.equal(owner.child.killed, true);
  }
});

test('either command rejects an oversized or unsynchronized reply', async () => {
  for (const cmd of ['trace', 'pipes']) {
    for (const oversized of [false, true]) {
      const owner = connect();
      await owner.exchange('start', worker);
      const { pending, id } = await owner.request(cmd);
      if (oversized) owner.child.stdout.write(Buffer.alloc(MAX_FRAME_BYTES + 1, 0x61));
      else owner.send({ id: id + 1, result: cmd === 'trace' ? trace : pipes });
      await assert.rejects(pending, oversized ? /too large/ : /invalid helper reply/);
      assert.equal(owner.child.stdin.destroyed, true);
    }
  }
});

test('trace qualification requires complete ancestry and preserves a witnessed mismatch', () => {
  const links = [
    { ...worker, parent: helper.pid, executable: 'C:\\Tools\\Node.EXE' },
    { ...leaf, parent: worker.pid, executable: 'cmd.exe' },
  ];
  assert.equal(traceLinks(trace, links), true);
  assert.equal(traceLinks({ ...trace, complete: false }, links), null);
  assert.equal(traceLinks(trace, [{ ...links[0], created: time(9) }, links[1]]), false);
  assert.equal(traceLinks(trace, [links[0], { ...links[1], parent: helper.pid }]), false);
  assert.equal(traceLinks(trace, [links[0], { ...links[1], executable: 'C:\\node.exe' }]), false);
  assert.equal(traceLinks(trace, [links[0]]), false);
});

test('no pipe means an inspected exact member has no matching holder, including nonstandard handles', () => {
  assert.equal(pipeMembership(pipes, leaf), true);
  assert.equal(pipeMembership(pipes, leaf, (holder) => holder.stdout), false);
  assert.equal(pipeMembership(pipes, leaf, (holder, group) =>
    !holder.stdout && group.some((peer) => peer.pid === worker.pid && peer.stdout)), true);
  assert.equal(pipeMembership({ ...pipes, groups: [] }, leaf), false);
  assert.equal(pipeMembership(pipes, { pid: 43, created: time(3) }), null);
  assert.equal(pipeMembership(pipes, { ...leaf, created: time(7) }), null);
  assert.equal(pipeMembership({ ...pipes, stable: false }, leaf), null);
});

test('qualification requires timely independent EOF and proven cleanup for a pass', () => {
  const exited = trace.entries[1];
  const ends = [{ pid: worker.pid, at: 9 }, { pid: worker.pid, at: 10 }];
  assert.equal(drainAfterExit(ends, exited, worker.pid), true);
  assert.equal(drainAfterExit([ends[0], { ...ends[1], at: 509 }], exited, worker.pid), false);
  assert.equal(drainAfterExit([ends[0], { ...ends[1], pid: helper.pid }], exited, worker.pid), false);
  assert.equal(drainAfterExit([ends[0], null], exited, worker.pid), null);
  assert.equal(drainAfterExit(ends, leaf, worker.pid), null);
  assert.equal(caseVerdict([true, true], true), 'pass');
  assert.equal(caseVerdict([true, null], true), 'unknown');
  assert.equal(caseVerdict([true], null), 'unknown');
  assert.equal(caseVerdict([], true), 'unknown');
  assert.equal(caseVerdict([false, null], null), 'fail');
  assert.equal(caseVerdict([true], false), 'fail');
});

for (const envState of ['set', 'unset']) {
  test(`qualification trees restore the ${envState} temp-root environment on success and failure`, () => {
    const suiteRoot = process.env.LLM_BRIDGE_TEST_TMP;
    const parent = makeTempTree('qualification-root-test-');
    const expected = envState === 'set' ? suiteRoot : undefined;
    try {
      if (expected === undefined) delete process.env.LLM_BRIDGE_TEST_TMP;
      const { root, makeTree } = createQualificationRoot('qualification-', parent);
      assert.equal(process.env.LLM_BRIDGE_TEST_TMP, expected);

      const dir = makeTree('case-');
      assert.equal(dirname(dir), root);
      assert.ok(statSync(dir).isDirectory());
      assert.equal(process.env.LLM_BRIDGE_TEST_TMP, expected);

      assert.throws(() => makeTree(join('missing-parent', 'case-')), { code: 'ENOENT' });
      assert.equal(process.env.LLM_BRIDGE_TEST_TMP, expected);
    } finally {
      process.env.LLM_BRIDGE_TEST_TMP = suiteRoot;
    }
  });
}
