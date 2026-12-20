import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { sliceTaskBodyBytes } from '../../src/home/lib/runner/task-body-bytes.mjs';
import { parseTaskHeader } from '../../src/home/lib/task-header.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const cases = [
  ['CRLF header and body, including a leading blank line',
    'order id: witness\r\nadvice: mechanical\r\n\r\nTask\r\nNext\r\n', '\r\nTask\r\nNext\r\n'],
  ['LF header and body', 'order id: witness\nTask\nNext\n', 'Task\nNext\n'],
  ['lone CR header and body', 'order id: witness\radvice: mechanical\rTask\rNext\r', 'Task\rNext\r'],
  ['mixed line endings', 'order id: witness\r\nadvice: mechanical\rslug: witness\nTask\rNext\r\nEnd\n',
    'Task\rNext\r\nEnd\n'],
  ['BOM with a header', '\uFEFForder id: witness\r\nTask\n', 'Task\n'],
  ['BOM without a header stays in the raw body', '\uFEFFTask\r\n', '\uFEFFTask\r\n'],
  ['no header', 'Task\rNext\n', 'Task\rNext\n'],
  ['multibyte header value', 'advice: café 東京 🧪\r\nTask\n', 'Task\n'],
  ['no final newline and trailing spaces', 'order id: witness\nTask  ', 'Task  '],
  ['repeated header-like line and body passage', 'slug: witness\r\n\nslug: witness\r\nTask\nTask\n',
    '\nslug: witness\r\nTask\nTask\n'],
  ['header ends at EOF', 'order id: witness', ''],
];

for (const [label, file, body] of cases) {
  test(`D30 captures the original bytes with ${label}`, () => {
    const fileBytes = Buffer.from(file, 'utf8');
    const header = parseTaskHeader(fileBytes.toString('utf8'));
    assert.deepEqual(sliceTaskBodyBytes(fileBytes, header.entries.length), Buffer.from(body, 'utf8'));
  });
}

function settle(taskFile) {
  const argsUrl = new URL('../../src/home/lib/runner/args.mjs', import.meta.url).href;
  const moduleUrl = new URL('../../src/home/lib/runner/task-input.mjs', import.meta.url).href;
  const script = `
    import fs from 'node:fs';
    import { mock } from 'node:test';
    import { parseArgs } from ${JSON.stringify(argsUrl)};
    import { settleTaskInput } from ${JSON.stringify(moduleUrl)};

    const opts = parseArgs(process.argv.slice(1));
    const readFile = mock.method(fs, 'readFileSync');
    const document = settleTaskInput(opts);
    const taskReads = readFile.mock.calls.filter(({ arguments: args }) => args[0] === opts['task-file']);
    console.log(JSON.stringify({ document, questions: opts.questions, verify: opts.verify,
      reads: taskReads.map(({ arguments: args }) => args) }));
  `;
  const argv = ['--input-type=module', '-e', script, '--', '--agent', 'codex-review', '--task-file', taskFile];
  const result = spawnSync(process.execPath, argv, { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function expectedFileBody(bytes) {
  return { channel: 'file', bytes: bytes.toJSON(), sha256: createHash('sha256').update(bytes).digest('hex') };
}

test('D30 settles a real file from one Buffer read and hashes the exact slice', () => {
  const dir = makeTempTree('task-body-bytes-');
  const taskFile = path.resolve(dir, 'task.md').replaceAll('\\', '/');
  const body = Buffer.concat([
    Buffer.from('\r\n## Task\rInspect ', 'utf8'),
    Buffer.from([0xff]),
    Buffer.from('\n## Questions\r\n- Why?\r## Verify\nnpm test  ', 'utf8'),
  ]);
  const header = Buffer.from(`\uFEFForder id: body-witness\r\nrepository: ${dir}\r`, 'utf8');
  fs.writeFileSync(taskFile, Buffer.concat([header, body]));

  const { document, questions, verify, reads } = settle(taskFile);
  assert.deepEqual(reads, [[taskFile]]);
  assert.deepEqual(document.taskBody, expectedFileBody(body));
  assert.equal(document.task, 'Inspect \uFFFD');
  assert.deepEqual(questions, ['Why?']);
  assert.equal(verify, 'npm test');
});

test('D30 settles a plain order from one Buffer read and hashes the raw body bytes', () => {
  const dir = makeTempTree('task-body-plain-');
  const taskFile = path.resolve(dir, 'task.md').replaceAll('\\', '/');
  const body = Buffer.from('\nInspect.\r\n', 'utf8');
  const header = Buffer.from(`order id: body-witness\nrepository: ${dir}\n`, 'utf8');
  fs.writeFileSync(taskFile, Buffer.concat([header, body]));

  const { document, reads } = settle(taskFile);
  assert.deepEqual(reads, [[taskFile]]);
  assert.equal(document.task, 'Inspect.');
  assert.deepEqual(document.taskBody, expectedFileBody(body));
});

test('D30 captures the file body of a resume order at intake', () => {
  const dir = makeTempTree('task-body-resume-');
  const taskFile = path.resolve(dir, 'task.md').replaceAll('\\', '/');
  const header = Buffer.from(`order id: body-witness\nrepository: ${dir}\nresume: prior-run — finish it\r\n`, 'utf8');
  const body = Buffer.from('\r\nFinish the review. \r', 'utf8');
  fs.writeFileSync(taskFile, Buffer.concat([header, body]));

  const { document } = settle(taskFile);
  assert.equal(document.header.grant.kind, 'resume');
  assert.equal(document.task, 'Finish the review.');
  assert.deepEqual(document.taskBody, expectedFileBody(body));
});
