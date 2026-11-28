/** Freezes the three receipt readers' acceptance rules before consolidation under OW-098 D6. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runnerReceipt } from '../src/home/lib/dispatcher-order.mjs';
import { cleanRunDir, parseReply } from '../src/home/hooks/reply-parser.mjs';
import { isFinalOutput } from '../src/home/lib/dispatcher-gate.mjs';

test('runnerReceipt preserves the first stdout candidate and its literal path', () => {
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
  ]) assert.equal(runnerReceipt(output), expected, JSON.stringify(output));
});

test('parseReply and cleanRunDir preserve reply receipt and verdict tolerance', () => {
  for (const [reply, expected, cleanup] of [
    ['RUN=/runs/new order-id=new', { runDirs: ['/runs/new'], claimed: undefined }],
    ['ATTACH=/runs/old order-id=old started=2026-11-20T13:40:00Z', { runDirs: ['/runs/old'], claimed: undefined },
      ['/runs/old order-id=old started=2026-11-20T13:40:00Z', '/runs/old']],
    ['log\r\nRUN=/runs/crlf order-id=crlf\r\nOK done\r\n', { runDirs: ['/runs/crlf'], claimed: 'OK' }],
    ['RUN=/runs/cr order-id=cr\r', { runDirs: [], claimed: undefined }, ['/runs/cr order-id=cr\r', '/runs/cr']],
    ['RUN=/runs/malformed\nATTACH=/runs/valid order-id=valid', { runDirs: ['/runs/malformed', '/runs/valid'], claimed: undefined }],
    ['RUN=/runs/empty-id order-id=', { runDirs: ['/runs/empty-id'], claimed: undefined },
      ['/runs/empty-id order-id=', '/runs/empty-id']],
    ['RUN=/runs/path order-id=inside order-id=actual', { runDirs: ['/runs/path'], claimed: undefined },
      ['/runs/path order-id=inside order-id=actual', '/runs/path']],
    ['Log first\nReceipt: RUN=/runs/embedded order-id=embedded\nOK done', { runDirs: ['/runs/embedded'], claimed: 'OK' }],
    ['RUN=/runs/mention', { runDirs: ['/runs/mention'], claimed: undefined }],
    ['See RUN=/runs/mention for details.', { runDirs: ['/runs/mention for details.'], claimed: undefined }],
    ['RUN=/runs/first order-id=first\nATTACH=/runs/second order-id=second', { runDirs: ['/runs/first', '/runs/second'], claimed: undefined }],
    ['RUN=/runs/first order-id=first ATTACH=/runs/second order-id=second', { runDirs: ['/runs/first'], claimed: undefined }],
    ['RUN=/runs/quoted` order-id=quoted', { runDirs: ['/runs/quoted'], claimed: undefined }, ['/runs/quoted` order-id=quoted', '/runs/quoted']],
    ['RUN=/runs/quoted" order-id=quoted', { runDirs: ['/runs/quoted'], claimed: undefined }, ['/runs/quoted" order-id=quoted', '/runs/quoted']],
    ["RUN=/runs/quoted' order-id=quoted", { runDirs: ['/runs/quoted'], claimed: undefined }, ["/runs/quoted' order-id=quoted", '/runs/quoted']],
    ['RUN=/runs/bold** order-id=bold', { runDirs: ['/runs/bold'], claimed: undefined }, ['/runs/bold** order-id=bold', '/runs/bold']],
    ['  RUN=/runs/indented order-id=indented', { runDirs: ['/runs/indented'], claimed: undefined }],
    ['RUN=/runs/verdict order-id=verdict\n  FAIL result', { runDirs: ['/runs/verdict'], claimed: 'FAIL' }],
    ['RUN=/runs/verdict order-id=verdict\n`LIMIT` reached', { runDirs: ['/runs/verdict'], claimed: 'LIMIT' }],
    ['RUN=/runs/verdict order-id=verdict\nResult: OK done', { runDirs: ['/runs/verdict'], claimed: undefined }],
    ['Result pending', { runDirs: [], claimed: undefined }],
  ]) {
    assert.deepEqual(parseReply(reply), expected, JSON.stringify(reply));
    if (cleanup) {
      const [input, expectedDir] = cleanup;
      assert.equal(cleanRunDir(input), expectedDir, JSON.stringify(input));
    }
  }
});

test('isFinalOutput checks for the STARTED prefix at the beginning of any line', () => {
  for (const [output, expected] of [
    ['STARTED x', false],
    ['STARTED ', false],
    ['STARTED', true],
    ['STARTED\tx', true],
    ['  STARTED x', true],
    ['log\r\nSTARTED x\r\nRUN=/runs/new order-id=new\r\n', false],
    ['log\r\nSTARTED\r\nATTACH=/runs/old order-id=old started=2026-11-20T13:40:00Z\r\n', true],
    ['RUN=/runs/new order-id=new', true],
    ['ATTACH=/runs/old order-id=old started=2026-11-20T13:40:00Z', true],
  ]) assert.equal(isFinalOutput(output), expected, JSON.stringify(output));
});
