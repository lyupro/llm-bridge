/** Verifies strict framing, capability spelling, and authentication of launch admissions. */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import {
  decodeLaunchAdmissionCapability, decodeLaunchAdmissionRecord, encodeLaunchAdmissionCapability,
  encodeLaunchAdmissionRecord, LAUNCH_ADMISSION_ISSUER, LAUNCH_ADMISSION_MAX_BYTES,
  LAUNCH_ADMISSION_NAME, LAUNCH_ADMISSION_RECEIPT_BYTES, LAUNCH_ADMISSION_RECEIPT_OFFSET,
  launchAdmissionRecordName, spentLaunchAdmissionReceipt,
} from '../src/home/lib/launch-admission-format.mjs';

const key = Buffer.alloc(32, 0xff);
const corrupt = { code: 'EADMISSIONCORRUPT' };
const receiptEnd = LAUNCH_ADMISSION_RECEIPT_OFFSET + LAUNCH_ADMISSION_RECEIPT_BYTES;
const binding = {
  executableIdentity: 'executable-id',
  argv: ['a b', '', '\ufeffÑ'],
  cwd: 'C:\\work',
  repository: 'C:\\repo',
  role: 'codex-build',
  access: 'write',
  orderId: 'order-1',
  taskBytes: Buffer.from([0xff, 0, 0xc3]),
  promptBytes: Buffer.from('final prompt', 'utf8'),
  schemaBytes: Buffer.from('schema', 'utf8'),
  carriedInputs: [{ name: 'scope.txt', bytes: Buffer.from([0, 0xff]) }],
  runDir: 'C:\\runs\\literal\\..\\run-1',
  workerArgv: ['exec', '--model', 'gpt-5.5', '--cd', 'C:\\worker dir'],
  profile: {
    model: 'gpt-5.5', model_source: 'family', family: 'gpt-5',
    effort: 'medium', effort_source: 'request', speed: '', speed_source: 'codex default',
  },
  requestAgent: 'codex-review',
  requestTaskFile: 'C:\\original tasks\\request Ñ.md',
  activationGeneration: 'activation_1.A-2',
};
const envelope = { issuer: LAUNCH_ADMISSION_ISSUER, homeIdentity: 'home-a', issuedAt: 123, expiresAt: 456, binding };
const requestFields = ['requestAgent', 'requestTaskFile', 'activationGeneration'];

function resign(record) {
  const macOffset = record.length - 32;
  createHmac('sha256', key)
    .update(record.subarray(0, LAUNCH_ADMISSION_RECEIPT_OFFSET))
    .update(record.subarray(receiptEnd, macOffset))
    .digest().copy(record, macOffset);
}

function replaceSignedText(file, offset, originalLength, text) {
  const replacement = Buffer.from(text, 'utf8');
  const record = Buffer.concat([file.subarray(0, offset), replacement, file.subarray(offset + originalLength)]);
  record.writeUInt32BE(replacement.length, offset - 4);
  record.writeUInt32BE(record.length, 4);
  resign(record);
  return record;
}

test('round trip preserves ordered elements, opaque bytes, the literal run directory and the worker snapshot', () => {
  const file = encodeLaunchAdmissionRecord(envelope, key);
  assert.equal(file.includes(key), false);
  const decoded = decodeLaunchAdmissionRecord(file, key);
  assert.deepEqual(decoded, { version: 1, ...envelope, receipt: 'pending' });
  assert.equal(Object.isFrozen(decoded.binding), true);
  assert.equal(Object.isFrozen(decoded.binding.argv), true);
  assert.equal(Object.isFrozen(decoded.binding.workerArgv), true);
  assert.equal(Object.isFrozen(decoded.binding.profile), true);
  assert.equal(Object.isFrozen(decoded.binding.carriedInputs), true);
  assert.equal(Object.isFrozen(decoded.binding.carriedInputs[0]), true);
  file.fill(0);
  decoded.binding.taskBytes.fill(0);
  decoded.binding.promptBytes.fill(0);
  decoded.binding.schemaBytes.fill(0);
  decoded.binding.carriedInputs[0].bytes.fill(0);
  assert.deepEqual(decoded.binding, binding);
});

test('encoding requires a plain string-valued profile and a worker argv array of strings', () => {
  for (const profile of [null, [], new Map(), { ...binding.profile, effort: 3 }]) {
    assert.throws(() => encodeLaunchAdmissionRecord({ ...envelope, binding: { ...binding, profile } }, key), TypeError);
  }
  for (const workerArgv of ['exec', ['exec', 3]]) {
    assert.throws(() => encodeLaunchAdmissionRecord({ ...envelope, binding: { ...binding, workerArgv } }, key), TypeError);
  }
});

test('decoding rejects signed profile text with a non-canonical spelling or invalid shape', () => {
  const file = encodeLaunchAdmissionRecord(envelope, key);
  const canonical = '{"effort":"medium","effort_source":"request","family":"gpt-5","model":"gpt-5.5",'
    + '"model_source":"family","speed":"","speed_source":"codex default"}';
  const requestBytes = requestFields.reduce((total, field) => total + 4 + Buffer.byteLength(binding[field], 'utf8'), 0);
  const profileEnd = file.length - 32 - requestBytes;
  const profileLength = Buffer.byteLength(canonical, 'utf8');
  const profileOffset = profileEnd - profileLength;
  assert.equal(file.toString('utf8', profileOffset, profileEnd), canonical);
  for (const text of [JSON.stringify(binding.profile), ` ${canonical}`, '{"effort":3}', '[]', 'null']) {
    const invalid = replaceSignedText(file, profileOffset, profileLength, text);
    assert.throws(() => decodeLaunchAdmissionRecord(invalid, key), corrupt);
  }
});

test('the original request and activation generation round trip as ordered fields after the profile', () => {
  for (const [requestTaskFile, activationGeneration] of [
    [binding.requestTaskFile, 'a'],
    ['/original tasks/request Ñ.md', 'A'.repeat(128)],
    ['D:/original tasks/request Ñ.md', binding.activationGeneration],
  ]) {
    const original = { ...binding, requestTaskFile, activationGeneration };
    const file = encodeLaunchAdmissionRecord({ ...envelope, binding: original }, key);
    const decoded = decodeLaunchAdmissionRecord(file, key).binding;
    let end = file.length - 32;
    for (const field of [...requestFields].reverse()) {
      const start = end - Buffer.byteLength(original[field], 'utf8');
      assert.equal(file.readUInt32BE(start - 4), end - start);
      assert.equal(file.toString('utf8', start, end), original[field]);
      assert.equal(decoded[field], original[field]);
      end = start - 4;
    }
    assert.equal(file[end - 1], 0x7d); // The canonical profile ends with a closing brace.
  }
});

test('invalid request and generation values are rejected even in a re-authenticated frame', () => {
  const file = encodeLaunchAdmissionRecord(envelope, key);
  for (const [field, values] of Object.entries({
    requestAgent: ['', 'review', 'codex-', 'codex-Review', 'codex-review2', 'codex-review\n'],
    requestTaskFile: ['', 'relative/task.md', 'C:task.md', '\\rooted\\task.md'],
    activationGeneration: ['', 'A'.repeat(129), 'a/b', 'a b', 'a\n', 'Ñ'],
  })) {
    const offset = file.indexOf(binding[field], 0, 'utf8');
    const length = Buffer.byteLength(binding[field], 'utf8');
    assert.ok(offset >= 0);
    for (const value of [...values, undefined, null, 1]) {
      assert.throws(() => encodeLaunchAdmissionRecord({ ...envelope, binding: { ...binding, [field]: value } }, key),
        TypeError, field);
    }
    for (const value of values) {
      const invalid = replaceSignedText(file, offset, length, value);
      assert.throws(() => decodeLaunchAdmissionRecord(invalid, key), corrupt, field);
    }
  }
});

test('changing one byte in each original request or generation field breaks authentication', () => {
  const file = encodeLaunchAdmissionRecord(envelope, key);
  for (const field of requestFields) {
    const offset = file.indexOf(binding[field], 0, 'utf8');
    assert.ok(offset >= 0);
    const changed = Buffer.from(file);
    changed[offset + Buffer.byteLength(binding[field], 'utf8') - 1] ^= 1;
    assert.throws(() => decodeLaunchAdmissionRecord(changed, key), corrupt, field);
    resign(changed);
    assert.notEqual(decodeLaunchAdmissionRecord(changed, key).binding[field], binding[field]);
  }
});

test('a one-byte change in the worker argv invalidates authentication', () => {
  const file = encodeLaunchAdmissionRecord(envelope, key);
  const offset = file.indexOf(binding.workerArgv.at(-1), 0, 'utf8');
  assert.ok(offset >= 0);
  file[offset] ^= 1;
  assert.throws(() => decodeLaunchAdmissionRecord(file, key), corrupt);
  resign(file);
  const decoded = decodeLaunchAdmissionRecord(file, key);
  assert.notDeepEqual(decoded.binding.workerArgv, binding.workerArgv);
});

test('changing any authenticated byte, including each binding field, invalidates the record', () => {
  const original = encodeLaunchAdmissionRecord(envelope, key);
  for (let offset = 0; offset < original.length; offset++) {
    if (offset >= LAUNCH_ADMISSION_RECEIPT_OFFSET && offset < receiptEnd) continue;
    const changed = Buffer.from(original);
    changed[offset] ^= 1;
    assert.throws(() => decodeLaunchAdmissionRecord(changed, key), corrupt, `offset ${offset}`);
  }
  assert.throws(() => decodeLaunchAdmissionRecord(original, Buffer.alloc(32)), corrupt);
});

test('argv boundaries are encoded and authenticated individually', () => {
  const pack = (argv) => encodeLaunchAdmissionRecord({ ...envelope, binding: { ...binding, argv } }, key);
  const single = pack(['a b']);
  const split = pack(['a', 'b']);
  assert.notDeepEqual(single.subarray(-32), split.subarray(-32));
  assert.deepEqual(decodeLaunchAdmissionRecord(single, key).binding.argv, ['a b']);
  assert.deepEqual(decodeLaunchAdmissionRecord(split, key).binding.argv, ['a', 'b']);
});

test('pending and spent are the only accepted receipt patterns', () => {
  const file = encodeLaunchAdmissionRecord(envelope, key);
  const spent = spentLaunchAdmissionReceipt();
  file[LAUNCH_ADMISSION_RECEIPT_OFFSET] = spent[0];
  assert.throws(() => decodeLaunchAdmissionRecord(file, key), corrupt);
  spent.copy(file, LAUNCH_ADMISSION_RECEIPT_OFFSET);
  assert.deepEqual(decodeLaunchAdmissionRecord(file, key), { version: 1, ...envelope, receipt: 'spent' });
  file.fill(0, LAUNCH_ADMISSION_RECEIPT_OFFSET, receiptEnd);
  assert.throws(() => decodeLaunchAdmissionRecord(file, key), corrupt);
});

test('format rejects oversized, truncated and malformed signed frames', () => {
  const file = encodeLaunchAdmissionRecord(envelope, key);
  assert.throws(() => decodeLaunchAdmissionRecord(Buffer.alloc(LAUNCH_ADMISSION_MAX_BYTES + 1), key), corrupt);
  assert.throws(() => encodeLaunchAdmissionRecord({
    ...envelope, binding: { ...binding, taskBytes: Buffer.alloc(LAUNCH_ADMISSION_MAX_BYTES) },
  }, key), RangeError);
  for (const length of [0, receiptEnd - 1, file.length - 1]) {
    assert.throws(() => decodeLaunchAdmissionRecord(file.subarray(0, length), key), corrupt);
  }
  for (const mutate of [
    (record) => record.writeUInt32BE(2, 0),
    (record) => record.writeUInt32BE(0xffff_ffff, receiptEnd),
    (record) => { record[receiptEnd + 4] = 0xff; },
    (record) => {
      const argvCountOffset = receiptEnd + 4 + Buffer.byteLength(envelope.issuer, 'utf8')
        + 4 + Buffer.byteLength(envelope.homeIdentity, 'utf8') + 16
        + 4 + Buffer.byteLength(binding.executableIdentity, 'utf8');
      record.writeUInt32BE(0xffff_ffff, argvCountOffset);
    },
  ]) {
    const invalid = Buffer.from(file);
    mutate(invalid);
    resign(invalid);
    assert.throws(() => decodeLaunchAdmissionRecord(invalid, key), corrupt);
  }
  const trailing = Buffer.concat([file.subarray(0, -32), Buffer.alloc(33)]);
  trailing.writeUInt32BE(trailing.length, 4);
  resign(trailing);
  assert.throws(() => decodeLaunchAdmissionRecord(trailing, key), corrupt);
});

test('capability decoding rejects aliases and file names are domain-separated digests', () => {
  const capability = encodeLaunchAdmissionCapability(key);
  assert.deepEqual(decodeLaunchAdmissionCapability(capability), key);
  for (const invalid of [null, `${capability}=`, `${capability}\n`, capability.slice(0, -1),
    capability.replace('v1.', 'v2.'), capability.replaceAll('_', '/'), `${capability.slice(0, -1)}9`]) {
    assert.throws(() => decodeLaunchAdmissionCapability(invalid), { code: 'EADMISSIONCAPABILITY' });
  }
  assert.throws(() => encodeLaunchAdmissionCapability(key.subarray(0, 31)), { code: 'EADMISSIONCAPABILITY' });
  const name = launchAdmissionRecordName(key);
  assert.match(name, LAUNCH_ADMISSION_NAME);
  assert.notEqual(name, `${key.toString('hex')}.bin`);
  assert.notEqual(name, launchAdmissionRecordName(Buffer.alloc(32)));
});
