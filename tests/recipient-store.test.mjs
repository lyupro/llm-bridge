import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { kernelLockStrategy } from '../src/home/lib/kernel-lock.mjs';
import { encodeRecipientRecord } from '../src/home/lib/recipient-record.mjs';
import {
  beginRecipientEnrollment, completeRecipientEnrollment, publishRecipientEnrolling, readRecipientRecord, withRecipientLock,
} from '../src/home/lib/recipient-store.mjs';
import { makeTempTree } from './temp-tree.mjs';

const workspaceUuid = '12345678-9abc-4def-8abc-123456789abc';
const otherWorkspace = '0190a1b2-c3d4-7e5f-0a1b-2c3d4e5f6a7b';
const rulesSha256 = 'ab'.repeat(32);
const now = () => new Date('2026-11-28T12:34:56.789Z');
const later = () => new Date('2026-11-28T12:35:00.000Z');
const lockSupported = kernelLockStrategy() !== null;
const requiresLock = { skip: !lockSupported && 'This platform has no kernel recipient lock' };
const makeHome = () => makeTempTree('recipient-store-');
const recordPath = (home) => path.join(home, 'state', 'recipient.json');

function seedRecord(home, bytes) {
  const file = recordPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

function fileIdentity(file) {
  const { dev, ino, size } = fs.statSync(file, { bigint: true });
  return { dev, ino, size };
}

test('reads a missing record and passes a short file to the decoder', async () => {
  const home = makeHome();
  assert.deepEqual(await readRecipientRecord(home), { status: 'missing' });
  assert.deepEqual(fs.readdirSync(home), []);
  seedRecord(home, Buffer.alloc(100));
  assert.deepEqual(await readRecipientRecord(home), { status: 'corrupt', reason: 'wrong record length' });
});

test('enrolls and reenrolls on one fixed-size file while preserving generation for the same UUID', requiresLock, async () => {
  const home = makeHome();
  const randomRevision = () => Buffer.alloc(16, 0xab);
  const initial = await beginRecipientEnrollment(home, { workspaceUuid, now, randomRevision });
  assert.deepEqual(initial, {
    state: 'preparing', revision: 'ab'.repeat(16), home: 'recipient/codex-home-1',
    generation: 1, updated_at: now().toISOString(), workspace_uuid: workspaceUuid,
  });
  assert.deepEqual(await readRecipientRecord(home), { status: 'preparing', body: initial });
  const file = recordPath(home);
  const identity = fileIdentity(file);
  assert.equal(identity.size, 4096n);

  const pending = await publishRecipientEnrolling(home, { revision: initial.revision, rulesSha256, now: later });
  assert.match(pending.revision, /^[0-9a-f]{32}$/);
  assert.notEqual(pending.revision, initial.revision);
  assert.deepEqual(pending, {
    ...initial,
    state: 'enrolling', revision: pending.revision, rules_sha256: rulesSha256, updated_at: later().toISOString(),
  });
  assert.deepEqual(await readRecipientRecord(home), { status: 'enrolling', body: pending });
  assert.deepEqual(fileIdentity(file), identity);

  const complete = await completeRecipientEnrollment(home, { revision: pending.revision, workspaceUuid, now: later });
  assert.deepEqual(complete, {
    ...pending,
    state: 'enrolled', route: 'openai-builtin', login_method: 'chatgpt',
    enrolled_at: later().toISOString(), updated_at: later().toISOString(),
  });
  assert.deepEqual(await readRecipientRecord(home), { status: 'enrolled', body: complete });
  assert.deepEqual(fileIdentity(file), identity);

  const second = await beginRecipientEnrollment(home, { workspaceUuid });
  assert.equal(second.generation, initial.generation);
  assert.match(second.revision, /^[0-9a-f]{32}$/);
  assert.notEqual(second.revision, initial.revision);
  assert.notEqual(second.revision, complete.revision);
  assert.equal(fs.readFileSync(file).includes(complete.revision), false);
  assert.equal(Object.hasOwn(second, 'rules_sha256'), false);
  assert.deepEqual(await readRecipientRecord(home), { status: 'preparing', body: second });
  assert.deepEqual(fileIdentity(file), identity);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['recipient.json']);

  const reenrolling = await publishRecipientEnrolling(home, { revision: second.revision, rulesSha256 });
  await completeRecipientEnrollment(home, { revision: reenrolling.revision, workspaceUuid, now });
  const other = await beginRecipientEnrollment(home, { workspaceUuid: otherWorkspace });
  assert.equal(other.generation, 2);
  assert.equal(other.home, 'recipient/codex-home-2');
  assert.deepEqual(await readRecipientRecord(home), { status: 'preparing', body: other });
  assert.deepEqual(fileIdentity(file), identity);
  assert.deepEqual(fs.readdirSync(home), ['state']);
});

for (const state of ['preparing', 'enrolling']) {
  test(`starts a fresh generation after an interrupted ${state} of the same workspace`, requiresLock, async () => {
    const home = makeHome();
    const initial = await beginRecipientEnrollment(home, { workspaceUuid });
    const interrupted = state === 'preparing' ? initial
      : await publishRecipientEnrolling(home, { revision: initial.revision, rulesSha256 });
    assert.deepEqual(await readRecipientRecord(home), { status: state, body: interrupted });

    const retry = await beginRecipientEnrollment(home, { workspaceUuid });
    assert.equal(retry.generation, interrupted.generation + 1);
    assert.equal(retry.home, 'recipient/codex-home-2');
    assert.notEqual(retry.revision, interrupted.revision);
    assert.deepEqual(await readRecipientRecord(home), { status: 'preparing', body: retry });
    assert.deepEqual(fs.readdirSync(home), ['state']);
  });
}

test('an absent workspace requires a fresh generation and can be supplied at completion', requiresLock, async () => {
  const home = makeHome();
  const initial = await beginRecipientEnrollment(home, {});
  assert.equal(Object.hasOwn(initial, 'workspace_uuid'), false);
  const second = await beginRecipientEnrollment(home, {});
  assert.equal(second.generation, initial.generation + 1);
  const pending = await publishRecipientEnrolling(home, { revision: second.revision, rulesSha256 });
  assert.equal(Object.hasOwn(pending, 'workspace_uuid'), false);
  // The clock defaults on completion exactly as it does on begin.
  const complete = await completeRecipientEnrollment(home, { revision: pending.revision, workspaceUuid });
  assert.equal(complete.enrolled_at, complete.updated_at);
  assert.ok(Number.isFinite(Date.parse(complete.enrolled_at)));
  assert.equal(complete.workspace_uuid, workspaceUuid);
  assert.equal(complete.generation, second.generation);
});

test('starts above existing recipient folders and leaves their contents and identities intact', requiresLock, async () => {
  const home = makeHome();
  const recipient = path.join(home, 'recipient');
  fs.mkdirSync(recipient);
  const folders = ['codex-home-1', 'codex-home-3'];
  const original = folders.map((folder) => {
    const directory = path.join(recipient, folder);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'fixture'), folder, 'utf8');
    return { directory, identity: fileIdentity(directory) };
  });
  fs.writeFileSync(path.join(recipient, 'codex-home-9'), 'ordinary file', 'utf8');

  const initial = await beginRecipientEnrollment(home, { workspaceUuid });
  assert.equal(initial.generation, 4);
  assert.equal(initial.home, 'recipient/codex-home-4');
  assert.deepEqual(fs.readdirSync(recipient).sort(), [...folders, 'codex-home-9']);
  for (const [index, { directory, identity }] of original.entries()) {
    assert.deepEqual(fileIdentity(directory), identity);
    assert.deepEqual(fs.readdirSync(directory), ['fixture']);
    assert.equal(fs.readFileSync(path.join(directory, 'fixture'), 'utf8'), folders[index]);
  }
});

test('a torn overwrite closes enrollment and recovery advances beyond the readable generation', requiresLock, async () => {
  const home = makeHome();
  const initial = await beginRecipientEnrollment(home, { workspaceUuid });
  const pending = await publishRecipientEnrolling(home, { revision: initial.revision, rulesSha256 });
  const enrolled = await completeRecipientEnrollment(home, { revision: pending.revision, workspaceUuid, now });
  seedRecord(home, encodeRecipientRecord({ ...enrolled, home: 'recipient/codex-home-7', generation: 7 }));
  fs.mkdirSync(path.join(home, 'recipient', 'codex-home-3'), { recursive: true });
  const file = recordPath(home);
  const identity = fileIdentity(file);
  const writeFailure = new Error('simulated interruption after 100 bytes');
  await assert.rejects(beginRecipientEnrollment(home, { workspaceUuid: otherWorkspace }, {
    async write(handle, bytes, offset, _length, position) {
      const result = await handle.write(bytes, offset, 100, position);
      assert.equal(result.bytesWritten, 100);
      throw writeFailure;
    },
  }), (error) => error === writeFailure);

  assert.deepEqual(fileIdentity(file), identity);
  assert.equal((await readRecipientRecord(home)).status, 'corrupt');
  const damaged = fs.readFileSync(file);
  await assert.rejects(beginRecipientEnrollment(home, { workspaceUuid }), { code: 'ERECIPIENTCORRUPT' });
  assert.deepEqual(fs.readFileSync(file), damaged);
  const recovered = await beginRecipientEnrollment(home, { workspaceUuid, recover: true });
  assert.equal(recovered.generation, 8);
  assert.notEqual(recovered.revision, enrolled.revision);
  assert.deepEqual(fileIdentity(file), identity);
  assert.deepEqual(await readRecipientRecord(home), { status: 'preparing', body: recovered });
});

test('recovery restores the fixed size in place and advances beyond the largest folder', requiresLock, async () => {
  const home = makeHome();
  const initial = await beginRecipientEnrollment(home, { workspaceUuid });
  fs.mkdirSync(path.join(home, 'recipient', 'codex-home-4'), { recursive: true });
  const file = recordPath(home);
  const identity = fileIdentity(file);
  fs.appendFileSync(file, Buffer.from([0x20]));
  assert.deepEqual(await readRecipientRecord(home), { status: 'corrupt', reason: 'wrong record length' });
  const recovered = await beginRecipientEnrollment(home, { workspaceUuid, recover: true });
  assert.equal(recovered.generation, 5);
  assert.notEqual(recovered.revision, initial.revision);
  assert.deepEqual(fileIdentity(file), identity);
  assert.deepEqual(await readRecipientRecord(home), { status: 'preparing', body: recovered });
});

test('publication refuses a stale preparation revision and a matching revision in the wrong state', requiresLock, async () => {
  const home = makeHome();
  const first = await beginRecipientEnrollment(home, { workspaceUuid });
  const current = await beginRecipientEnrollment(home, { workspaceUuid });
  const file = recordPath(home);
  const preparingBytes = fs.readFileSync(file);
  await assert.rejects(publishRecipientEnrolling(home, { revision: first.revision, rulesSha256 }), {
    code: 'ERECIPIENTSTALE',
  });
  assert.deepEqual(fs.readFileSync(file), preparingBytes);

  const published = await publishRecipientEnrolling(home, { revision: current.revision, rulesSha256 });
  const enrollingBytes = fs.readFileSync(file);
  await assert.rejects(publishRecipientEnrolling(home, { revision: published.revision, rulesSha256 }), {
    code: 'ERECIPIENTSTALE',
  });
  assert.deepEqual(fs.readFileSync(file), enrollingBytes);
});

test('completion refuses a matching preparation revision without changing bytes', requiresLock, async () => {
  const home = makeHome();
  const preparing = await beginRecipientEnrollment(home, { workspaceUuid });
  const file = recordPath(home);
  const original = fs.readFileSync(file);
  await assert.rejects(completeRecipientEnrollment(home, { revision: preparing.revision, workspaceUuid, now }), {
    code: 'ERECIPIENTSTALE',
  });
  assert.deepEqual(fs.readFileSync(file), original);
});

test('rejects stale revisions and mismatched workspaces without changing bytes', requiresLock, async () => {
  const home = makeHome();
  await assert.rejects(completeRecipientEnrollment(home, { revision: '0'.repeat(32), workspaceUuid, now }), {
    code: 'ERECIPIENTSTALE',
  });
  assert.deepEqual(fs.readdirSync(home), []);
  const firstPreparation = await beginRecipientEnrollment(home, { workspaceUuid });
  const first = await publishRecipientEnrolling(home, { revision: firstPreparation.revision, rulesSha256 });
  const currentPreparation = await beginRecipientEnrollment(home, { workspaceUuid });
  const current = await publishRecipientEnrolling(home, { revision: currentPreparation.revision, rulesSha256 });
  const file = recordPath(home);
  const original = fs.readFileSync(file);
  await assert.rejects(completeRecipientEnrollment(home, { revision: first.revision, workspaceUuid, now }), {
    code: 'ERECIPIENTSTALE',
  });
  assert.deepEqual(fs.readFileSync(file), original);
  await assert.rejects(completeRecipientEnrollment(home, { revision: current.revision, workspaceUuid: otherWorkspace, now }), {
    code: 'ERECIPIENTMISMATCH',
  });
  assert.deepEqual(fs.readFileSync(file), original);
});

test('refuses a valid future schema even during recovery', requiresLock, async () => {
  const home = makeHome();
  const valid = encodeRecipientRecord({
    state: 'preparing', revision: 'a'.repeat(32), home: 'recipient/codex-home-1',
    generation: 1, updated_at: now().toISOString(), workspace_uuid: workspaceUuid,
  });
  // The checksum covers the body, so changing only the schema digit preserves it.
  const schemaDigit = Buffer.byteLength('{"schema":', 'utf8');
  valid[schemaDigit] = 0x32;
  seedRecord(home, valid);
  assert.deepEqual(await readRecipientRecord(home), { status: 'unsupported', schema: 2 });
  for (const recover of [false, true]) {
    await assert.rejects(beginRecipientEnrollment(home, { workspaceUuid, recover }), { code: 'ERECIPIENTUNSUPPORTED' });
    assert.deepEqual(fs.readFileSync(recordPath(home)), valid);
  }
});

test('rejects a synced readback with a valid checksum and a different body', requiresLock, async () => {
  const home = makeHome();
  const different = {
    state: 'preparing', revision: 'b'.repeat(32), home: 'recipient/codex-home-1',
    generation: 1, updated_at: now().toISOString(), workspace_uuid: workspaceUuid,
  };
  const bytes = encodeRecipientRecord(different);
  await assert.rejects(beginRecipientEnrollment(home, { workspaceUuid, now, randomRevision: () => 'a'.repeat(32) }, {
    write(handle, _intended, offset, length, position) {
      return handle.write(bytes, offset, Math.min(length, 1024), position);
    },
  }), { code: 'ERECIPIENTWRITE' });
  assert.deepEqual(await readRecipientRecord(home), { status: 'preparing', body: different });
});

test('serializes two competing enrollment writers', requiresLock, async () => {
  const home = makeHome();
  const results = await Promise.all([
    beginRecipientEnrollment(home, { workspaceUuid }),
    beginRecipientEnrollment(home, { workspaceUuid: otherWorkspace }),
  ]);
  const [first, last] = results.sort((a, b) => a.generation - b.generation);
  assert.deepEqual([first.generation, last.generation], [1, 2]);
  assert.notEqual(first.revision, last.revision);
  assert.deepEqual(await readRecipientRecord(home), { status: 'preparing', body: last });
});

test('refuses a busy recipient lock and releases it after the action throws', requiresLock, async () => {
  const home = makeHome();
  const failure = new Error('action failed');
  await assert.rejects(withRecipientLock(home, async () => {
    await assert.rejects(withRecipientLock(`${home}${path.sep}.`, () => assert.fail('lock action ran'), { waitMs: 200 }), {
      code: 'ERECIPIENTBUSY',
    });
    throw failure;
  }), (error) => error === failure);
  assert.equal(await withRecipientLock(home, () => 'released', { waitMs: 200 }), 'released');
});

test('refuses enrollment without a qualified kernel lock', {
  skip: lockSupported && 'This platform has a kernel recipient lock',
}, async () => {
  const home = makeHome();
  await assert.rejects(withRecipientLock(home, () => assert.fail('lock action ran')), { code: 'ERECIPIENTUNSUPPORTED' });
  await assert.rejects(beginRecipientEnrollment(home, { workspaceUuid }), { code: 'ERECIPIENTUNSUPPORTED' });
  await assert.rejects(publishRecipientEnrolling(home, { revision: '0'.repeat(32), rulesSha256 }), {
    code: 'ERECIPIENTUNSUPPORTED',
  });
  await assert.rejects(completeRecipientEnrollment(home, { revision: '0'.repeat(32), workspaceUuid, now }), {
    code: 'ERECIPIENTUNSUPPORTED',
  });
  assert.deepEqual(fs.readdirSync(home), []);
});
