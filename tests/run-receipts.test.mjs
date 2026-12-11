/** Freezes run receipt bytes and reader acceptance with independent literals for OW-098 D6. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  attachLine,
  attachReference,
  cleanReceiptDir,
  continuationNotice,
  continuedLine,
  firstStdoutReceiptDir,
  hasStartedLine,
  liveAttachNotice,
  noRunNotice,
  pendingNotice,
  receiptRunId,
  repeatHintLine,
  replyReceiptDirs,
  runLine,
  runReference,
  savedReplyNotice,
  startedLine,
} from '../src/home/lib/run-receipts.mjs';

test('formatters preserve literal run, attach and continuation lines', () => {
  assert.equal(runLine('/runs/new', 'new'), 'RUN=/runs/new order-id=new');
  assert.equal(
    startedLine({ agent: 'codex', slug: 'receipt-owner', orderId: 'new', workerPid: 123 }),
    'STARTED agent=codex slug=receipt-owner order-id=new worker-pid=123',
  );
  assert.equal(
    repeatHintLine('`order-id`'),
    'To get the verdict, repeat the identical command with the same `order-id`; it will attach to this run and will not start a second run.',
  );
  assert.equal(
    attachLine('/runs/old', 'old', '2026-11-20T13:40:00Z'),
    'ATTACH=/runs/old order-id=old started=2026-11-20T13:40:00Z',
  );
  assert.equal(
    savedReplyNotice('2026-11-20T13:40:00Z'),
    'This is the answer of the previous run started at 2026-11-20T13:40:00Z; no new work was started.',
  );
  assert.equal(
    liveAttachNotice('2026-11-20T13:40:00Z'),
    'Attached to the run already in progress since 2026-11-20T13:40:00Z; no new work was started, and this invocation is waiting for its verdict.',
  );
  assert.equal(pendingNotice('1m 5s'), 'Run is still in progress; elapsed 1m 5s.');
  assert.equal(noRunNotice('missing'), 'No run exists for order id "missing"; --no-wait never starts a new run.');
  assert.equal(continuedLine('/runs/child', 'parent'), 'CONTINUED=/runs/child from=parent');
  assert.equal(
    continuationNotice(),
    "The run above stopped and was continued automatically in the same Codex thread; the verdict below is the continuation's.",
  );
});

test('formatters preserve literal help placeholders', () => {
  assert.equal(runLine('<run-dir>', '<order-id>'), 'RUN=<run-dir> order-id=<order-id>');
  assert.equal(
    startedLine({ agent: '<agent>', slug: '<slug>', orderId: '<order-id>', workerPid: '<worker-pid>' }),
    'STARTED agent=<agent> slug=<slug> order-id=<order-id> worker-pid=<worker-pid>',
  );
  assert.equal(
    repeatHintLine('`order id:`'),
    'To get the verdict, repeat the identical command with the same `order id:`; it will attach to this run and will not start a second run.',
  );
  assert.equal(
    attachLine('<run-dir>', '<order-id>', '<started>'),
    'ATTACH=<run-dir> order-id=<order-id> started=<started>',
  );
  assert.equal(
    savedReplyNotice('<started>'),
    'This is the answer of the previous run started at <started>; no new work was started.',
  );
  assert.equal(
    liveAttachNotice('<started>'),
    'Attached to the run already in progress since <started>; no new work was started, and this invocation is waiting for its verdict.',
  );
  assert.equal(pendingNotice('<elapsed>'), 'Run is still in progress; elapsed <elapsed>.');
  assert.equal(noRunNotice('<order-id>'), 'No run exists for order id "<order-id>"; --no-wait never starts a new run.');
  assert.equal(continuedLine('<run-dir>', '<parent-run>'), 'CONTINUED=<run-dir> from=<parent-run>');
});

test('OW-098 D36 appends a non-empty string ID as the last field', () => {
  const startedAt = '2026-11-20T13:40:00Z';
  assert.equal(runLine('/runs/new', 'new', 'attempt'), 'RUN=/runs/new order-id=new run-id=attempt');
  assert.equal(
    attachLine('/runs/old', 'old', startedAt, 'attempt'),
    'ATTACH=/runs/old order-id=old started=2026-11-20T13:40:00Z run-id=attempt',
  );
  for (const id of [undefined, null, '', 123]) {
    assert.equal(runLine('/runs/new', 'new', id), 'RUN=/runs/new order-id=new');
    assert.equal(
      attachLine('/runs/old', 'old', startedAt, id),
      'ATTACH=/runs/old order-id=old started=2026-11-20T13:40:00Z',
    );
  }
});

test('receiptRunId accepts only a trailing ID after the receipt metadata', () => {
  for (const [line, expected] of [
    ['RUN=/runs/new order-id=new run-id=attempt', 'attempt'],
    ['ATTACH=/runs/old order-id=old started=then run-id=attempt\r', 'attempt'],
    ['RUN=/runs/new order-id=new', null],
    ['ATTACH=/runs/old order-id=old started=then', null],
    ['RUN=/runs/path run-id=inside order-id=new', null],
    ['ATTACH=/runs/path run-id=inside order-id=old started=then', null],
    ['RUN=/runs/path run-id=inside order-id=new run-id=attempt', 'attempt'],
    ['ATTACH=/runs/path run-id=inside order-id=old started=then run-id=attempt', 'attempt'],
    ['RUN=/runs/path run-id=inside', null],
    ['ATTACH=/runs/path started=inside order-id=old run-id=attempt', null],
    ['ATTACH=/runs/old order-id=old run-id=attempt started=then', null],
    ['RUN=/runs/new order-id=new run-id=', null],
    ['RUN=/runs/new order-id=new run-id=attempt next=extra', null],
    ['RUN=/runs/new order-id=new\nlog run-id=attempt', null],
    ['LOG=/runs/new order-id=new run-id=attempt', null],
    [null, null],
  ]) assert.equal(receiptRunId(line), expected, JSON.stringify(line));
});

test('a trailing attempt ID leaves folder extraction unchanged', () => {
  const dir = '/runs/path run-id=inside';
  for (const [label, fields] of [['RUN=', 'order-id=new'], ['ATTACH=', 'order-id=old started=then']]) {
    for (const suffix of ['', ' run-id=attempt']) {
      const body = `${dir} ${fields}${suffix}`;
      const receipt = `${label}${body}`;
      assert.equal(firstStdoutReceiptDir(`log\r\n${receipt}\r\nOK\r\n`), dir);
      assert.deepEqual(replyReceiptDirs(`Receipt: ${receipt}\nOK`), [dir]);
      assert.equal(cleanReceiptDir(body), dir);
    }
  }
});

test('no-run notices quote order ids as JSON strings', () => {
  assert.equal(
    noRunNotice('with"quote'),
    'No run exists for order id "with\\"quote"; --no-wait never starts a new run.',
  );
  assert.equal(noRunNotice(undefined), 'No run exists for order id ""; --no-wait never starts a new run.');
});

test('short references preserve literal paths and placeholders', () => {
  assert.equal(runReference('/runs/new'), 'RUN=/runs/new');
  assert.equal(attachReference('/runs/old'), 'ATTACH=/runs/old');
  assert.equal(runReference('<path>'), 'RUN=<path>');
  assert.equal(attachReference('<path>'), 'ATTACH=<path>');
});

test('firstStdoutReceiptDir preserves the first stdout candidate and its literal path', () => {
  for (const [output, expected] of [
    ['RUN=/runs/new order-id=new', '/runs/new'],
    ['ATTACH=/runs/old order-id=old started=2026-11-20T13:40:00Z', '/runs/old'],
    ['log\r\nRUN=/runs/crlf order-id=crlf\r\nOK done\r\n', '/runs/crlf'],
    ['RUN=/runs/cr order-id=cr\r', '/runs/cr'],
    ['RUN=/runs/malformed\nATTACH=/runs/valid order-id=valid', null],
    ['RUN=/runs/empty-id order-id=', '/runs/empty-id'],
    ['RUN=/runs/path order-id=inside order-id=actual', '/runs/path order-id=inside'],
    ['Log first\nReceipt: RUN=/runs/embedded order-id=embedded\nOK done', null],
    ['RUN=/runs/mention', null],
    ['See RUN=/runs/mention for details.', null],
    ['RUN=/runs/first order-id=first\nATTACH=/runs/second order-id=second', '/runs/first'],
    ['RUN=/runs/first order-id=first ATTACH=/runs/second order-id=second', '/runs/first order-id=first ATTACH=/runs/second'],
    ['RUN=/runs/quoted` order-id=quoted', '/runs/quoted`'],
    ['RUN=/runs/quoted" order-id=quoted', '/runs/quoted"'],
    ["RUN=/runs/quoted' order-id=quoted", "/runs/quoted'"],
    ['RUN=/runs/bold** order-id=bold', '/runs/bold**'],
    ['  RUN=/runs/indented order-id=indented', null],
    ['RUN= order-id=empty', null],
    [null, null],
  ]) assert.equal(firstStdoutReceiptDir(output), expected, JSON.stringify(output));
});

test('replyReceiptDirs preserves receipt extraction from prose and runner output', () => {
  for (const [reply, expected] of [
    ['RUN=/runs/new order-id=new', ['/runs/new']],
    ['ATTACH=/runs/old order-id=old started=2026-11-20T13:40:00Z', ['/runs/old']],
    ['log\r\nRUN=/runs/crlf order-id=crlf\r\nOK done\r\n', ['/runs/crlf']],
    ['RUN=/runs/cr order-id=cr\r', []],
    ['RUN=/runs/malformed\nATTACH=/runs/valid order-id=valid', ['/runs/malformed', '/runs/valid']],
    ['RUN=/runs/empty-id order-id=', ['/runs/empty-id']],
    ['RUN=/runs/path order-id=inside order-id=actual', ['/runs/path']],
    ['Log first\nReceipt: RUN=/runs/embedded order-id=embedded\nOK done', ['/runs/embedded']],
    ['RUN=/runs/mention', ['/runs/mention']],
    ['See RUN=/runs/mention for details.', ['/runs/mention for details.']],
    ['RUN=/runs/first order-id=first\nATTACH=/runs/second order-id=second', ['/runs/first', '/runs/second']],
    ['RUN=/runs/first order-id=first ATTACH=/runs/second order-id=second', ['/runs/first']],
    ['RUN=/runs/quoted` order-id=quoted', ['/runs/quoted']],
    ['RUN=/runs/quoted" order-id=quoted', ['/runs/quoted']],
    ["RUN=/runs/quoted' order-id=quoted", ['/runs/quoted']],
    ['RUN=/runs/bold** order-id=bold', ['/runs/bold']],
    ['  RUN=/runs/indented order-id=indented', ['/runs/indented']],
    ['RUN=/runs/verdict order-id=verdict\n  FAIL result', ['/runs/verdict']],
    ['RUN=/runs/verdict order-id=verdict\n`LIMIT` reached', ['/runs/verdict']],
    ['RUN=/runs/verdict order-id=verdict\nResult: OK done', ['/runs/verdict']],
    ['Result pending', []],
  ]) assert.deepEqual(replyReceiptDirs(reply), expected, JSON.stringify(reply));
});

test('cleanReceiptDir cuts at the first metadata field and strips trailing markup', () => {
  for (const [value, expected] of [
    ['/runs/old order-id=old started=2026-11-20T13:40:00Z', '/runs/old'],
    ['/runs/cr order-id=cr\r', '/runs/cr'],
    ['/runs/empty-id order-id=', '/runs/empty-id'],
    ['/runs/path order-id=inside order-id=actual', '/runs/path'],
    ['/runs/quoted` order-id=quoted', '/runs/quoted'],
    ['/runs/quoted" order-id=quoted', '/runs/quoted'],
    ["/runs/quoted' order-id=quoted", '/runs/quoted'],
    ['/runs/bold** order-id=bold', '/runs/bold'],
    [' /runs/path**\tstarted=then order-id=after ', '/runs/path'],
  ]) assert.equal(cleanReceiptDir(value), expected, JSON.stringify(value));
});

test('hasStartedLine checks for the STARTED prefix at the beginning of any line', () => {
  for (const [output, expected] of [
    ['STARTED x', true],
    ['STARTED ', true],
    ['STARTED', false],
    ['STARTED\tx', false],
    ['  STARTED x', false],
    ['log\r\nSTARTED x\r\nRUN=/runs/new order-id=new\r\n', true],
    ['log\r\nSTARTED\r\nATTACH=/runs/old order-id=old started=2026-11-20T13:40:00Z\r\n', false],
    ['RUN=/runs/new order-id=new', false],
    ['ATTACH=/runs/old order-id=old started=2026-11-20T13:40:00Z', false],
  ]) assert.equal(hasStartedLine(output), expected, JSON.stringify(output));
});

test('receipt module has no imports or host API calls', () => {
  const source = readFileSync(new URL('../src/home/lib/run-receipts.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:import\b|require\s*\(|console\s*\.|process\s*\.)/);
});

test('receipt labels match the bare spellings used in prose', async () => {
  const { runLabel, attachLabel, startedLabel } = await import('../src/home/lib/run-receipts.mjs');
  assert.equal(runLabel(), 'RUN=');
  assert.equal(attachLabel(), 'ATTACH=');
  assert.equal(startedLabel(), 'STARTED');
});
