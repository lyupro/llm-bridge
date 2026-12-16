/** Guards OW-098 D21 recovery of frozen reply text across a runner crash. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { test } from 'node:test';
import { RUNNER_CRASH_NOTE_FILE } from '../../src/home/lib/meta/runner-crash-note.mjs';
import { SETTLEMENT_CLOSE_FILE, settlementCloseBytes } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { collect, exitCodeFor, renderReply } from '../../src/home/lib/write-meta.mjs';
import { COMPLETED_COMMAND, makeRun } from '../meta/test-fixtures.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runnerUrl = new URL('../../src/home/lib/run-codex.mjs', import.meta.url).href;
const contextUrl = new URL('../../src/home/lib/runner/run-context.mjs', import.meta.url).href;
const agent = 'codex-build';
const runId = '12345678-9abc-4def-8abc-123456789abc';
const foreignRunId = '23456789-abcd-4efa-9bcd-23456789abcd';
const crashMessage = 'crash during close';
const crashLine = `Runner crashed after the verdict was recorded: ${crashMessage}`;
const frozenReply = 'Frozen reply — résumé\r\nTrailing whitespace \n';
const read = (dir, name) => fs.readFileSync(path.join(dir, name));

function withRecordedRun(work, { recordId = true } = {}) {
  return withTempTree('crash-close-record-', async (root) => {
    const dir = path.join(root, '2026-12-04_190000.rid1_crash-close-record');
    fs.renameSync(makeRun({
      stderr: 'existing diagnostic\n',
      events: [{ type: 'thread.started', thread_id: 'crash-close-record-fixture' }, COMPLETED_COMMAND],
      status: { state: 'running', agent, stop: { trigger: 'exit' } },
    }), dir);
    if (recordId) publishRunId(dir, runId);
    const { meta } = await collect(dir, agent, 0);
    assert.equal(meta.status, 'FAIL');
    await work(dir, meta);
  });
}

function saveClose(dir, fields = {}) {
  const bytes = settlementCloseBytes({
    version: 1, runId, finishedAt: '2026-12-04T19:00:00.000Z',
    endCause: 'completed', endCauseReason: null,
    recoveryDecision: { disposition: 'reserved', childRunId: foreignRunId, reason: null },
    reply: frozenReply, ...fields,
  });
  fs.writeFileSync(path.join(dir, SETTLEMENT_CLOSE_FILE), bytes);
  return bytes;
}

function crash(dir, meta, { throwOnCloseRead = false, provenReply } = {}) {
  const code = `
    import fs from 'node:fs';
    import { installRunnerCrashBoundary } from ${JSON.stringify(runnerUrl)};
    import { emitReply, setRun, setWorkerDir } from ${JSON.stringify(contextUrl)};
    ${throwOnCloseRead ? `
      const readFileSync = fs.readFileSync;
      fs.readFileSync = (file, ...args) => {
        if (file === ${JSON.stringify(path.join(dir, SETTLEMENT_CLOSE_FILE))}) throw null;
        return readFileSync(file, ...args);
      };
    ` : ''}
    installRunnerCrashBoundary();
    setWorkerDir(${JSON.stringify(dir)});
    setRun(${JSON.stringify(dir)}, ${JSON.stringify(agent)});
    ${provenReply === undefined ? '' : `emitReply(${JSON.stringify(provenReply)});`}
    throw new Error(${JSON.stringify(crashMessage)});
  `;
  const child = spawnSync(process.execPath, isolatedNodeArgs(makeAccountProfile(), ['--input-type=module', '--eval', code]), {
    encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null, child.stderr);
  assert.equal(child.status, exitCodeFor(meta.status), child.stderr);
  assert.equal(child.stdout, '');
  for (const file of [SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE]) {
    assert.equal(fs.existsSync(path.join(dir, file)), false, file);
  }
}

function assertCrashNote(dir, phase) {
  assert.deepEqual(JSON.parse(read(dir, RUNNER_CRASH_NOTE_FILE).toString('utf8')), {
    version: 1, phase, error: crashMessage, log: 'stderr.log',
  });
}

function assertE17Reply(dir, meta, integrityKind) {
  const expected = `${renderReply(dir, agent, meta)}\n${crashLine}\nLog: llm-bridge read ${dir}\n`;
  assert.deepEqual(read(dir, 'reply.txt'), Buffer.from(expected, 'utf8'));
  assert.equal(fs.existsSync(path.join(dir, RUNNER_CRASH_NOTE_FILE)), false);
  const integrityLines = read(dir, 'stderr.log').toString('utf8').split(/\r?\n/)
    .filter((line) => line.startsWith('settlement close record unusable:'));
  assert.deepEqual(integrityLines, integrityKind ? [`settlement close record unusable: ${integrityKind}`] : []);
}

for (const [label, reply] of [['the frozen text', frozenReply], ['an empty string', '']]) {
  test(`a crash before publication writes ${label} with the usual newline`, () => withRecordedRun((dir, meta) => {
    const closeBytes = saveClose(dir, { reply });

    crash(dir, meta);

    assert.deepEqual(read(dir, 'reply.txt'), Buffer.from(`${reply}\n`, 'utf8'));
    assertCrashNote(dir, 'before_reply');
    assert.deepEqual(read(dir, SETTLEMENT_CLOSE_FILE), closeBytes);
  }));
}

for (const [label, bytes, phase] of [
  ['identical', Buffer.from(`${frozenReply}\n`, 'utf8'), 'before_reply'],
  ['conflicting', Buffer.from('Another reply\r\n', 'utf8'), 'reply_not_published'],
]) {
  test(`a crash preserves a reply already on disk when it is ${label}`, () => withRecordedRun((dir, meta) => {
    const closeBytes = saveClose(dir);
    fs.writeFileSync(path.join(dir, 'reply.txt'), bytes);

    crash(dir, meta);

    assert.deepEqual(read(dir, 'reply.txt'), bytes);
    assertCrashNote(dir, phase);
    assert.deepEqual(read(dir, SETTLEMENT_CLOSE_FILE), closeBytes);
  }));
}

test('a proved reply takes precedence over frozen close text', () => withRecordedRun((dir, meta) => {
  const closeBytes = saveClose(dir);
  const provenReply = 'Reply already published by this worker';

  crash(dir, meta, { provenReply });

  assert.deepEqual(read(dir, 'reply.txt'), Buffer.from(`${provenReply}\n`, 'utf8'));
  assertCrashNote(dir, 'after_reply');
  assert.deepEqual(read(dir, SETTLEMENT_CLOSE_FILE), closeBytes);
}));

for (const [label, kind, prepare, options] of [
  ['null reply', 'null-reply', (dir) => saveClose(dir, { reply: null })],
  ['foreign run ID', 'foreign-run-id', (dir) => saveClose(dir, { runId: foreignRunId })],
  ['missing run ID', 'unrecorded-run-id', saveClose, { recordId: false }],
  ['broken JSON', 'invalid', (dir) => fs.writeFileSync(path.join(dir, SETTLEMENT_CLOSE_FILE), '{', 'utf8')],
  ['directory', 'unreadable', (dir) => fs.mkdirSync(path.join(dir, SETTLEMENT_CLOSE_FILE))],
  ['exception while reading', 'unreadable', saveClose, { throwOnCloseRead: true }],
]) {
  test(`a close record with ${label} preserves evidence and takes the E17 path`, () => withRecordedRun((dir, meta) => {
    prepare(dir);
    const closePath = path.join(dir, SETTLEMENT_CLOSE_FILE);
    const snapshotClose = () => fs.statSync(closePath).isDirectory()
      ? fs.readdirSync(closePath) : read(dir, SETTLEMENT_CLOSE_FILE);
    const before = snapshotClose();

    crash(dir, meta, options);

    assertE17Reply(dir, meta, kind);
    assert.deepEqual(snapshotClose(), before);
  }, options));
}

test('an absent close record preserves the E17 reply bytes', () => withRecordedRun((dir, meta) => {
  crash(dir, meta);

  assertE17Reply(dir, meta);
  assert.equal(fs.existsSync(path.join(dir, SETTLEMENT_CLOSE_FILE)), false);
}));
