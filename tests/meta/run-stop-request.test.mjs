/** Guards OW-098 D24's durable request and its reuse for the same owner generation. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildStopRequest, parseStopRequestBytes, readStopRequest, STOP_REQUEST_VERSION, stopRequestBytes, stopRequestFile,
} from '../../src/home/lib/meta/run-stop-request.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { publishStopRequest } from '../../src/home/lib/runner/stop-request.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const otherRunId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const ownerGeneration = 2;
const requestId = randomUUID();
const requestedAt = '2026-12-06T21:15:00.000Z';
const proposal = { ownerGeneration, requestId, requestedAt };
const facts = { version: 1, runId, ...proposal };

function withAttempt(work) {
  return withTempTree('stop-request-', (root) => {
    const runDir = path.join(root, 'project', '2026-12-06_211500.rid1_slug');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    return work(runDir, { gated: true, runDir, runId });
  });
}

test('builds a frozen v1 stop request and round-trips its canonical bytes', () => {
  const record = buildStopRequest({ ...proposal, runId, version: STOP_REQUEST_VERSION });
  const bytes = Buffer.from(`${JSON.stringify(facts, null, 2)}\n`, 'utf8');
  assert.equal(stopRequestFile(ownerGeneration), 'stop-request.2.json');
  assert.deepEqual(record, facts);
  assert.ok(Object.isFrozen(record));
  assert.deepEqual(stopRequestBytes(record), bytes);
  const parsed = parseStopRequestBytes(bytes, ownerGeneration);
  assert.deepEqual(parsed, record);
  assert.ok(Object.isFrozen(parsed));
  assert.deepEqual(stopRequestBytes(parsed), bytes);
});

test('requires every field and rejects invalid values and signal targets', () => {
  for (const field of Object.keys(facts)) {
    const incomplete = { ...facts };
    delete incomplete[field];
    assert.throws(() => buildStopRequest(incomplete), new RegExp(`stopRequest\\.${field} is required`));
  }
  for (const [field, value] of [
    ['version', 2],
    ['version', '1'],
    ['runId', 'not-a-uuid'],
    ['ownerGeneration', 0],
    ['ownerGeneration', -1],
    ['ownerGeneration', 1.5],
    ['ownerGeneration', '2'],
    ['requestId', 'not-a-uuid'],
    ['requestId', 'da23cedd-6587-5a43-9957-a7fe233ddb09'],
    ['requestedAt', '2026-12-06'],
    ['requestedAt', '2026-02-30T21:15:00.000Z'],
  ]) {
    assert.throws(() => buildStopRequest({ ...facts, [field]: value }), {
      name: 'TypeError', message: new RegExp(`^${field} `),
    }, field);
  }
  assert.throws(() => buildStopRequest({ ...facts, pid: 123 }), /stopRequest\.pid is not allowed/);
  assert.throws(() => stopRequestFile('../2'), /ownerGeneration must be a positive integer/);
  assert.throws(() => parseStopRequestBytes(Buffer.from([0xff]), ownerGeneration), /must be UTF-8/);
});

test('reader reports an absent request or a generation mismatch', () => withAttempt((runDir) => {
  assert.deepEqual(readStopRequest(runDir, ownerGeneration), { kind: 'absent' });
  assert.deepEqual(readStopRequest(path.join(runDir, RUN_ID_FILE), ownerGeneration), { kind: 'absent' });
  const otherGeneration = ownerGeneration + 1;
  const bytes = stopRequestBytes(facts);
  fs.writeFileSync(path.join(runDir, stopRequestFile(otherGeneration)), bytes);
  assert.throws(() => parseStopRequestBytes(bytes, otherGeneration), /ownerGeneration must match the file name/);
  assert.deepEqual(readStopRequest(runDir, otherGeneration), { kind: 'invalid' });
}));

test('only a held gate for the recorded attempt can publish', () => withAttempt((runDir, gate) => {
  for (const candidate of [
    undefined, { ...gate, gated: false }, { ...gate, runDir: path.dirname(runDir) }, { ...gate, runId: otherRunId },
  ]) {
    assert.throws(() => publishStopRequest(runDir, candidate, proposal), { code: 'EATTEMPTGATE' });
    assert.deepEqual(fs.readdirSync(runDir), [RUN_ID_FILE]);
  }
}));

test('publishes the first request, reuses it on repeat and keeps generations separate', () =>
  withAttempt((runDir, gate) => {
    const bytes = stopRequestBytes(facts);
    assert.deepEqual(publishStopRequest(runDir, gate, proposal), { outcome: 'published', record: facts });
    assert.deepEqual(readStopRequest(runDir, ownerGeneration), { kind: 'present', value: facts, bytes });
    assert.deepEqual(publishStopRequest(runDir, gate, proposal), { outcome: 'existing', record: facts });
    const repeat = { ...proposal, requestId: randomUUID(), requestedAt: '2026-12-06T21:16:00.000Z' };
    assert.deepEqual(publishStopRequest(runDir, gate, repeat), { outcome: 'existing', record: facts });

    const next = { ...repeat, ownerGeneration: ownerGeneration + 1 };
    const nextRecord = { ...facts, ...next };
    assert.deepEqual(publishStopRequest(runDir, gate, next), { outcome: 'published', record: nextRecord });
    assert.deepEqual(readStopRequest(runDir, next.ownerGeneration),
      { kind: 'present', value: nextRecord, bytes: stopRequestBytes(nextRecord) });
    assert.deepEqual(fs.readFileSync(path.join(runDir, stopRequestFile(ownerGeneration))), bytes);
  }));

test('refuses corrupt, foreign or mismatched records and preserves their bytes', () =>
  withAttempt((runDir, gate) => {
    const file = path.join(runDir, stopRequestFile(ownerGeneration));
    for (const bytes of [
      Buffer.from('{broken', 'utf8'),
      stopRequestBytes({ ...facts, runId: otherRunId }),
      stopRequestBytes({ ...facts, ownerGeneration: ownerGeneration + 1 }),
    ]) {
      fs.writeFileSync(file, bytes);
      assert.throws(() => publishStopRequest(runDir, gate, proposal), { code: 'ESTOPREQUEST' });
      assert.deepEqual(fs.readFileSync(file), bytes);
    }
  }));

test('refuses an unreadable request', () => withAttempt((runDir, gate) => {
  const file = path.join(runDir, stopRequestFile(ownerGeneration));
  fs.mkdirSync(file);
  assert.deepEqual(readStopRequest(runDir, ownerGeneration), { kind: 'unreadable' });
  assert.throws(() => publishStopRequest(runDir, gate, proposal), { code: 'ESTOPREQUEST' });
  assert.ok(fs.statSync(file).isDirectory());
}));

test('reuses a matching request that appears before the atomic publish', (t) => withAttempt((runDir, gate) => {
  const file = path.join(runDir, stopRequestFile(ownerGeneration));
  const winner = { ...facts, requestId: randomUUID() };
  const bytes = stopRequestBytes(winner);
  const linkSync = fs.linkSync;
  t.mock.method(fs, 'linkSync', (source, target) => {
    if (target === file) fs.writeFileSync(file, bytes, { flag: 'wx' });
    linkSync(source, target);
  });
  assert.deepEqual(publishStopRequest(runDir, gate, proposal), { outcome: 'existing', record: winner });
  assert.deepEqual(fs.readFileSync(file), bytes);
}));
