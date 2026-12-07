import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createCaseTree } from '../../scripts/release-check/host-tool-opencode-case.mjs';
import { qualifyOpenCode } from '../../scripts/release-check/host-tool-opencode-qualify.mjs';
import { firstStdoutReceiptDir } from '../../src/home/lib/run-receipts.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const stub = new URL('./fixtures/host-tool-claude/stub-cli.mjs', import.meta.url);
const fake = fileURLToPath(new URL('./fixtures/host-tool-opencode/fake-opencode.mjs', import.meta.url));
const usualStdout = Buffer.from('Grüße\r\nПривет\r\n', 'utf8');
const usualStderr = Buffer.from('stub stderr\r\n', 'utf8');

test('the stub records argv and prints a full receipt before waiting for release', async () => {
  const parent = makeTempTree('plan84 interrupt-');
  const argv = path.join(parent, 'argv.jsonl');
  const release = path.join(parent, 'release');
  const receipt = `RUN=${path.join(parent, 'runs', 'attempt')} order-id=plan84-probe`;
  const receiptBytes = Buffer.from(`${receipt}\n`, 'utf8');
  const args = ['run', 'probe order.md'];
  const child = spawn(process.execPath, [fileURLToPath(stub), ...args], {
    env: { HOST_TOOL_STUB_ARGV: argv, HOST_TOOL_STUB_RECEIPT: receipt, HOST_TOOL_STUB_RELEASE: release },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10_000,
  });
  const closed = once(child, 'close');
  const received = Promise.withResolvers();
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (chunk) => {
    stdout.push(chunk);
    if (chunk.includes(0x0a)) received.resolve(Buffer.concat(stdout));
  });
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  try {
    const firstLine = await Promise.race([received.promise, closed.then(([code, signal]) => {
      assert.fail(`Stub closed before the receipt arrived (${code}, ${signal}).`);
    })]);
    assert.deepEqual(firstLine, receiptBytes);
    assert.equal(await readFile(argv, 'utf8'), `${JSON.stringify(args)}\n`);
    // Let the held child check the missing release file across multiple poll intervals.
    await delay(75);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.deepEqual(Buffer.concat(stdout), receiptBytes);
    assert.deepEqual(stderr, []);

    await writeFile(release, '', 'utf8');
    assert.deepEqual(await closed, [0, null]);
    assert.deepEqual(Buffer.concat(stdout), Buffer.concat([receiptBytes, usualStdout]));
    assert.deepEqual(Buffer.concat(stderr), usualStderr);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed.catch(() => {});
  }
});

test('without a receipt the stub preserves its exact stdout and stderr bytes', () => {
  const argv = path.join(makeTempTree('plan84 interrupt-'), 'argv.jsonl');
  const result = spawnSync(process.execPath, [fileURLToPath(stub)], {
    env: { HOST_TOOL_STUB_ARGV: argv }, windowsHide: true, timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.deepEqual(result.stdout, usualStdout);
  assert.deepEqual(result.stderr, usualStderr);
});

test('only held OpenCode case trees embed a case-local receipt and release path', async () => {
  const parent = makeTempTree('plan84 interrupt-');
  const normal = await createCaseTree(parent);
  const held = await createCaseTree(parent, { hold: true });
  const stubSetup = (tree) => [
    `process.env.LLM_BRIDGE_RUNS_ROOT = ${JSON.stringify(tree.runsRoot)};`,
    `process.env.HOST_TOOL_STUB_ARGV = ${JSON.stringify(tree.stubArgv)};`,
  ];
  const stubImport = `await import(${JSON.stringify(stub.href)});`;
  assert.equal(Object.hasOwn(normal, 'stubReceipt'), false);
  assert.equal(Object.hasOwn(normal, 'stubRelease'), false);
  assert.equal(await readFile(normal.stubCli, 'utf8'), [...stubSetup(normal), stubImport, ''].join('\n'));

  assert.equal(path.dirname(held.stubRelease), held.captureDir);
  await assert.rejects(stat(held.stubRelease), { code: 'ENOENT' });
  assert.match(held.stubReceipt, /^RUN=.+ order-id=\S+$/u);
  const runDir = firstStdoutReceiptDir(held.stubReceipt);
  assert.equal(path.dirname(runDir), held.runsRoot);
  assert.equal(await readFile(held.stubCli, 'utf8'), [
    ...stubSetup(held),
    `process.env.HOST_TOOL_STUB_RECEIPT = ${JSON.stringify(held.stubReceipt)};`,
    `process.env.HOST_TOOL_STUB_RELEASE = ${JSON.stringify(held.stubRelease)};`,
    stubImport,
    '',
  ].join('\n'));
});

test('a qualifying OpenCode turn starts with the session-bearing step event', async () => {
  const tree = makeTempTree('plan84 interrupt-');
  const sessionId = 'ses_plan84_interrupt_fixture';
  const { root, verdict } = await qualifyOpenCode({
    test: { stub: fake, tree, version: '2.4.5', sessionId },
  });
  assert.equal(verdict.qualified, true);
  const [first, second] = (await readFile(path.join(root, 'capture', 'stdout.jsonl'), 'utf8'))
    .trimEnd().split(/\r?\n/u).map((line) => JSON.parse(line));
  assert.equal(first.type, 'step_start');
  assert.ok(Number.isSafeInteger(first.timestamp));
  assert.equal(first.sessionID, sessionId);
  assert.equal(first.part.type, 'step-start');
  assert.equal(first.part.sessionID, sessionId);
  assert.match(first.part.id, /\S/u);
  assert.match(first.part.messageID, /\S/u);
  assert.equal(second.type, 'tool_use');
});
