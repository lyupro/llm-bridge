import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import { SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_INTENT_FILE } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { createReplyWaitProgress, REPLY_WAIT_IDLE_MS } from '../../src/home/lib/runner/reply-wait-progress.mjs';
import { withTempTree } from '../temp-tree.mjs';

const idle = 300_000;

function stamp(file, seconds) {
  fs.writeFileSync(file, 'heartbeat\n', 'utf8');
  fs.utimesSync(file, seconds, seconds);
}

test('advancing heartbeats extend a monotonic five-minute deadline', () =>
  withTempTree('reply-heartbeat-', (dir) => {
    assert.equal(REPLY_WAIT_IDLE_MS, idle);
    const heartbeat = path.join(dir, HEARTBEAT_FILE);
    stamp(heartbeat, 100);
    let time = 0;
    const poll = createReplyWaitProgress(dir, { marked: false, now: () => time });
    for (let tick = 1; tick <= 4; tick += 1) {
      time += 120_000;
      stamp(heartbeat, 100 + tick);
      assert.equal(poll().expired, false);
    }
    time += idle - 1;
    assert.equal(poll().expired, false);
    time += 1;
    assert.equal(poll().expired, true);
  }));

test('a regression, disappearance and return to the high-water mark do not renew the wait', () =>
  withTempTree('reply-heartbeat-regress-', (dir) => {
    const heartbeat = path.join(dir, HEARTBEAT_FILE);
    stamp(heartbeat, 100);
    let time = 0;
    const poll = createReplyWaitProgress(dir, { marked: false, now: () => time });
    time += 100_000;
    stamp(heartbeat, 99);
    assert.equal(poll().expired, false);
    fs.unlinkSync(heartbeat);
    time += 100_000;
    assert.equal(poll().expired, false);
    stamp(heartbeat, 100);
    time += 100_000;
    assert.equal(poll().expired, true);
  }));

test('heartbeat progress is local to the target folder', () =>
  withTempTree('reply-heartbeat-other-', (dir) => {
    const target = path.join(dir, 'target');
    fs.mkdirSync(target);
    let time = 0;
    const poll = createReplyWaitProgress(target, { marked: false, now: () => time });
    stamp(path.join(dir, HEARTBEAT_FILE), 100);
    time = idle;
    assert.equal(poll().expired, true);
  }));

test('settlement stages renew the wait once each and never regress', () =>
  withTempTree('reply-settlement-', (dir) => {
    let time = 0;
    const poll = createReplyWaitProgress(dir, { marked: true, now: () => time });
    for (const file of [SETTLEMENT_INTENT_FILE, 'meta.json', SETTLEMENT_CLOSE_FILE]) {
      time += idle - 1;
      fs.writeFileSync(path.join(dir, file), 'published\n', 'utf8');
      assert.equal(poll().expired, false);
    }
    fs.unlinkSync(path.join(dir, SETTLEMENT_CLOSE_FILE));
    time += idle - 1;
    assert.equal(poll().expired, false);
    fs.writeFileSync(path.join(dir, SETTLEMENT_CLOSE_FILE), 'rewritten\n', 'utf8');
    time += 1;
    assert.equal(poll().expired, true);
  }));
