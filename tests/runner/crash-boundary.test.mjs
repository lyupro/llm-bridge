/** Verifies the runner's crash replies and artifact publication boundaries. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { test } from 'node:test';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { RUNNER_CRASH_NOTE_FILE } from '../../src/home/lib/meta/runner-crash-note.mjs';
import { collect, exitCodeFor, noRecountLine, renderReply } from '../../src/home/lib/write-meta.mjs';
import {
  adoptRun, emitReply, getRun, setRun, setWorkerDir,
} from '../../src/home/lib/runner/run-context.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { buildResult, COMPLETED_COMMAND, makeRun } from '../meta/test-fixtures.mjs';

import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';

function assertRunnerFault(text) {
  const rows = text.trimEnd().split(/\r?\n/);
  const action = orderDiagnosticMessage('next-action', { variant: 'runner-fault' });
  assert.deepEqual(rows.filter((row) => row.startsWith('Action:')), [action]);
}

const runnerUrl = new URL('../../src/home/lib/run-codex.mjs', import.meta.url).href;
const contextUrl = new URL('../../src/home/lib/runner/run-context.mjs', import.meta.url).href;
const agent = 'codex-build';
const crashMessage = `continuation\n reservation\t failed ${'x'.repeat(180)}`;
const crashNoteError = `continuation reservation failed ${'x'.repeat(118)}`;
const crashLine = `Runner crashed after the verdict was recorded: ${
  crashMessage.replace(/\s+/g, ' ').slice(0, 150)
}`;
const publicationMessage = `record publication\n denied\t ${'x'.repeat(180)}`;
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
const readJson = (dir, file) => readJsonFileSync(path.join(dir, file));

function crash({ dir, currentAgent = agent, parent, launcher = false, failPublication, replyBeforeCrash }) {
  const code = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { installRunnerCrashBoundary } from ${JSON.stringify(runnerUrl)};
    import { adoptRun, emitReply, setRun, setWorkerDir } from ${JSON.stringify(contextUrl)};
    ${failPublication ? `
      const renameSync = fs.renameSync;
      fs.renameSync = (source, destination, ...args) => {
        if (destination === ${JSON.stringify(path.join(dir, failPublication))}) {
          throw Object.assign(new Error(${JSON.stringify(publicationMessage)}), { code: 'EIO' });
        }
        return renameSync(source, destination, ...args);
      };
      syncBuiltinESMExports();
    ` : ''}
    installRunnerCrashBoundary();
    setWorkerDir(${JSON.stringify(launcher ? null : parent ?? dir)});
    setRun(${JSON.stringify(parent ?? dir)}, ${JSON.stringify(currentAgent)});
    ${parent ? `adoptRun(${JSON.stringify(dir)}, ${JSON.stringify(currentAgent)});` : ''}
    ${replyBeforeCrash === undefined ? '' : `
      assert.deepEqual(emitReply(${JSON.stringify(replyBeforeCrash)}), { outcome: 'published' });
    `}
    throw new Error(${JSON.stringify(crashMessage)});
  `;
  const child = spawnSync(process.execPath, isolatedNodeArgs(makeAccountProfile(), ['--input-type=module', '--eval', code]), {
    encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null, child.stderr);
  return child;
}

async function recordedRun(result) {
  const dir = makeRun({
    result,
    stderr: 'existing diagnostic\n',
    events: [{ type: 'thread.started', thread_id: 'crash-boundary-fixture' }, COMPLETED_COMMAND],
    status: { state: 'running', agent, stop: { trigger: 'exit' } },
  });
  return { dir, ...(await collect(dir, agent, 0)) };
}

function assertRecordedFiles(dir, before) {
  for (const file of ['meta.json', 'status.json']) {
    assert.deepEqual(fs.readFileSync(path.join(dir, file)), before[file], `${file} changed`);
  }
  assert.equal(readJson(dir, 'status.json').state, 'finished');
}

// Plan_80 E17, A14/A15 and OW-098 D21: later crashes preserve the collected verdict and reply.
for (const [label, result, expectedStatus] of [
  ['FAIL without a result', undefined, 'FAIL'],
  ['OK with a result', buildResult([]), 'OK'],
]) {
  test(`crash preserves a collected ${label} verdict and reply`, async () => {
    const { dir, meta, reply } = await recordedRun(result);
    assert.equal(meta.status, expectedStatus);
    if (expectedStatus === 'FAIL') assert.match(reply, /Continuation:/);
    const before = Object.fromEntries(['meta.json', 'status.json'].map((file) => [
      file, fs.readFileSync(path.join(dir, file)),
    ]));
    const replyBytes = Buffer.from(`${reply}\n`, 'utf8');
    const stderr = read(dir, 'stderr.log');

    const child = crash({ dir, replyBeforeCrash: reply });

    assert.equal(child.status, exitCodeFor(meta.status), child.stderr);
    assertRecordedFiles(dir, before);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'reply.txt')), replyBytes);
    assert.ok(read(dir, 'stderr.log').startsWith(`${stderr}\nrun-codex crash: Error: `));
    assert.ok(read(dir, 'stderr.log').includes(crashMessage));
    assert.match(read(dir, 'stderr.log'), /\n\s+at /);
    assert.deepEqual(readJson(dir, RUNNER_CRASH_NOTE_FILE), {
      version: 1, phase: 'after_reply', error: crashNoteError, log: 'stderr.log',
    });
  });
}

test('crash leaves a conflicting reply untouched when the worker never proved publication', async () => {
  const { dir, meta } = await recordedRun(buildResult([]));
  const replyFile = path.join(dir, 'reply.txt');
  const replyBytes = Buffer.from('reply from a different process\r\n', 'utf8');
  fs.writeFileSync(replyFile, replyBytes);

  const child = crash({ dir });

  assert.equal(child.status, exitCodeFor(meta.status), child.stderr);
  assert.deepEqual(fs.readFileSync(replyFile), replyBytes);
  assert.deepEqual(readJson(dir, RUNNER_CRASH_NOTE_FILE), {
    version: 1, phase: 'reply_not_published', error: crashNoteError, log: 'stderr.log',
  });
});

test('a conflicting crash note preserves its original bytes and the verdict exit code', async () => {
  const { dir, meta, reply } = await recordedRun(buildResult([]));
  const noteFile = path.join(dir, RUNNER_CRASH_NOTE_FILE);
  const noteBytes = Buffer.from(JSON.stringify({
    version: 1, phase: 'after_reply', error: 'earlier error', log: 'stderr.log',
  }), 'utf8');
  fs.writeFileSync(noteFile, noteBytes);

  const child = crash({ dir, replyBeforeCrash: reply });

  assert.equal(child.status, exitCodeFor(meta.status), child.stderr);
  assert.deepEqual(fs.readFileSync(noteFile), noteBytes);
  assert.equal(child.stdout, '');
});

for (const [label, contents] of [
  ['missing metadata', undefined],
  ['unreadable JSON', '{'],
  ['metadata without a string status', JSON.stringify({ status: 0 })],
  ['null metadata', 'null'],
]) {
  test(`crash without a verdict writes FAIL: ${label}`, () => {
    const dir = makeTempTree('crash-no-verdict-');
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ state: 'running', agent }));
    if (contents !== undefined) fs.writeFileSync(path.join(dir, 'meta.json'), contents);

    const child = crash({ dir });

    assert.equal(child.status, exitCodeFor('FAIL'), child.stderr);
    const meta = readJson(dir, 'meta.json');
    assert.equal(meta.status, 'FAIL');
    assert.match(meta.reason, /^Codex runner crashed:/);
    assert.equal(readJson(dir, 'status.json').state, 'failed');
    const rows = read(dir, 'reply.txt').trimEnd().split('\n');
    const action = orderDiagnosticMessage('next-action', { variant: 'fail-no-result' });
    assert.deepEqual(rows, [
      `FAIL — ${meta.reason}`, action, `Log: llm-bridge read ${dir}`, noRecountLine(dir), `Run: ${dir}`,
    ]);

    assert.match(read(dir, 'stderr.log'), /run-codex crash: Error:/);
  });
}

// OW-108 D1: the manual-inspection line must preserve launch evidence in the recorded reply.
test('a crash before the verdict preserves the sandbox probe row', () => {
  const dir = makeTempTree('crash-with-sandbox-probe-');
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
    state: 'running', agent, sandbox_probe: { outcome: 'inconclusive', reason: 'fixture' },
  }));

  const child = crash({ dir });

  assert.equal(child.status, exitCodeFor('FAIL'), child.stderr);
  assert.deepEqual(read(dir, 'reply.txt').trimEnd().split('\n'), [
    `FAIL — ${readJson(dir, 'meta.json').reason}`,
    orderDiagnosticMessage('next-action', { variant: 'fail-no-result' }),
    'Sandbox probe: inconclusive — fixture The run started without a sandbox check.',
    `Log: llm-bridge read ${dir}`,
    noRecountLine(dir),
    `Run: ${dir}`,
  ]);
});

for (const reason of ['recorded reason', null]) {
  test(`render failure preserves the verdict with ${reason === null ? 'a fallback' : 'its'} reason`, async () => {
    const { dir, meta } = await recordedRun();
    meta.status = 'LIMIT';
    meta.reason = reason;
    fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    const before = Object.fromEntries(['meta.json', 'status.json'].map((file) => [
      file, fs.readFileSync(path.join(dir, file)),
    ]));

    // Unknown agent makes renderReply throw without mocking or changing production modules.
    const child = crash({ dir, currentAgent: 'unknown-agent' });

    assert.equal(child.status, exitCodeFor(meta.status), child.stderr);
    assertRecordedFiles(dir, before);
    assert.equal(read(dir, 'reply.txt'), [
      `LIMIT — ${reason ?? 'verdict recorded in meta.json'}`,
      crashLine,
      `Log: llm-bridge read ${dir}\n`,
    ].join('\n'));
  });
}

// OW-067, Plan_81 D2: reply.txt must never certify a verdict that failed publication.
test('a worker crash before metadata publication leaves no reply and logs the failure', () => {
  const dir = makeTempTree('crash-meta-publication-');
  const status = JSON.stringify({ state: 'running', agent });
  fs.writeFileSync(path.join(dir, 'status.json'), status);

  const child = crash({ dir, failPublication: 'meta.json' });

  assert.equal(child.status, exitCodeFor('FAIL'), child.stderr);
  assert.equal(child.stdout, '');
  assert.equal(fs.existsSync(path.join(dir, 'reply.txt')), false);
  assert.equal(fs.existsSync(path.join(dir, 'meta.json')), false);
  assert.equal(read(dir, 'status.json'), status);
  assert.match(read(dir, 'stderr.log'), /run-codex crash: Error:/);
  assert.ok(read(dir, 'stderr.log').includes(`run folder ${dir}; failure could not be recorded:`));
  assert.ok(read(dir, 'stderr.log').includes(publicationMessage.replace(/\s+/g, ' ').slice(0, 150)));
  assertRunnerFault(read(dir, 'stderr.log'));
  assert.ok(read(dir, 'stderr.log').endsWith(`\n${noRecountLine(dir)}\n`));
});

// OW-067, Plan_81: failed status publication does not invalidate a published verdict.
test('a worker crash after metadata publication renders the verdict despite status failure', () => {
  const dir = makeTempTree('crash-status-publication-');
  const status = JSON.stringify({ state: 'running', agent });
  fs.writeFileSync(path.join(dir, 'status.json'), status);

  const child = crash({ dir, failPublication: 'status.json' });

  const meta = readJson(dir, 'meta.json');
  assert.equal(meta.status, 'FAIL');
  assert.equal(child.status, exitCodeFor(meta.status), child.stderr);
  assert.equal(child.stdout, '');
  assert.equal(read(dir, 'status.json'), status);
  assert.equal(read(dir, 'reply.txt'), [
    renderReply(dir, agent, meta), crashLine, `Log: llm-bridge read ${dir}\n`,
  ].join('\n'));
});

test('a launcher crash without a record names the existing run folder on stdout', () => {
  const dir = makeTempTree('crash-launcher-publication-');

  const child = crash({ dir, launcher: true, failPublication: 'meta.json' });

  assert.equal(child.status, exitCodeFor('FAIL'), child.stderr);
  assert.equal(child.stdout, `FAIL — Codex runner crashed in run folder ${dir}; `
    + `failure could not be recorded: ${publicationMessage.replace(/\s+/g, ' ').slice(0, 150)}\n`
    + orderDiagnosticMessage('next-action', { variant: 'runner-fault' }) + `\n${noRecountLine(dir)}\n`);
  assertRunnerFault(child.stdout);
  assert.doesNotMatch(child.stdout, /before creating the run folder/);
  assert.equal(fs.existsSync(path.join(dir, 'reply.txt')), false);
  assert.equal(fs.existsSync(path.join(dir, 'meta.json')), false);
  assert.ok(read(dir, 'stderr.log').includes(child.stdout.trim()));
});

test('a crash without a current run folder keeps the bare launcher reply', () => {
  const child = crash({ dir: null, launcher: true });

  assert.equal(child.status, exitCodeFor('FAIL'), child.stderr);
  assert.equal(child.stdout, [
    `FAIL — Codex runner crashed before creating the run folder: ${
      crashMessage.replace(/\s+/g, ' ').slice(0, 150)
    }`,
    'No artifacts; nothing to inspect',
    orderDiagnosticMessage('next-action', { variant: 'runner-fault' }) + '\n',
  ].join('\n'));
  assertRunnerFault(child.stdout);
});

test('a launcher crash with a recorded verdict answers on stdout', async () => {
  const { dir, meta, reply } = await recordedRun(buildResult([]));
  const before = Object.fromEntries(['meta.json', 'status.json'].map((file) => [
    file, fs.readFileSync(path.join(dir, file)),
  ]));

  const child = crash({ dir, launcher: true });

  assert.equal(child.status, exitCodeFor(meta.status), child.stderr);
  assertRecordedFiles(dir, before);
  assert.equal(child.stdout, `${reply}\n${crashLine}\nLog: llm-bridge read ${dir}\n`);
  assert.equal(fs.existsSync(path.join(dir, 'reply.txt')), false);
});

// Plan_80 E17, A12: adopting a child must move both the crash target and reply destination.
test('adoptRun sends crash artifacts and the reply to the child only', async () => {
  const { dir: parent } = await recordedRun();
  const childDir = makeTempTree('crash-child-');
  fs.writeFileSync(path.join(childDir, 'status.json'), JSON.stringify({ state: 'running', agent }));
  const before = Object.fromEntries(fs.readdirSync(parent).map((file) => [
    file, fs.readFileSync(path.join(parent, file)),
  ]));

  const child = crash({ dir: childDir, parent });

  assert.equal(child.status, exitCodeFor('FAIL'), child.stderr);
  assert.equal(readJson(childDir, 'meta.json').status, 'FAIL');
  assert.equal(readJson(childDir, 'status.json').state, 'failed');
  assert.match(read(childDir, 'reply.txt'), /^FAIL — Codex runner crashed:/);
  assert.match(read(childDir, 'stderr.log'), /run-codex crash: Error:/);
  assert.deepEqual(fs.readdirSync(parent), Object.keys(before));
  for (const [file, bytes] of Object.entries(before)) {
    assert.deepEqual(fs.readFileSync(path.join(parent, file)), bytes, `${file} changed in parent`);
  }
  assert.equal(fs.existsSync(path.join(parent, 'reply.txt')), false);
});

test('adoptRun moves emitReply and the current agent together', () => {
  const parent = makeTempTree('reply-parent-');
  const child = makeTempTree('reply-child-');
  try {
    setWorkerDir(parent);
    setRun(parent, agent);
    adoptRun(child, 'codex-scout');
    assert.deepEqual(getRun(), { dir: child, agent: 'codex-scout' });
    emitReply('x');
    assert.equal(read(child, 'reply.txt'), 'x\n');
    assert.deepEqual(fs.readdirSync(parent), []);
  } finally {
    setWorkerDir(null);
    setRun(null, null);
  }
});

test('adoptRun refuses the launcher without changing its context', () => {
  setWorkerDir(null);
  setRun('launcher-run', agent);
  try {
    assert.throws(() => adoptRun('child-run', 'codex-scout'), {
      message: 'adoptRun is for the worker half only',
    });
    assert.deepEqual(getRun(), { dir: 'launcher-run', agent });
  } finally {
    setRun(null, null);
  }
});
