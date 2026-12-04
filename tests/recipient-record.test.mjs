import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  decodeRecipientRecord,
  encodeRecipientRecord,
  RECIPIENT_RECORD_BYTES,
  RECIPIENT_RECORD_SCHEMA,
  RECIPIENT_STATES,
  recipientHomePath,
} from '../src/home/lib/recipient-record.mjs';

const workspaceUuid = '12345678-9abc-4def-8abc-123456789abc';
const preparing = {
  state: 'preparing',
  revision: '0123456789abcdef0123456789abcdef',
  home: 'recipient/codex-home-3',
  generation: 3,
  updated_at: '2026-11-28T12:34:56.789Z',
};
const enrolling = {
  ...preparing,
  state: 'enrolling',
  rules_sha256: 'ab'.repeat(32),
};
const enrolled = {
  ...enrolling,
  state: 'enrolled',
  workspace_uuid: workspaceUuid,
  route: 'openai-builtin',
  login_method: 'chatgpt',
  enrolled_at: '2026-11-28T12:30:00Z',
};

const sha256 = (json) => createHash('sha256').update(json, 'utf8').digest('hex');

function envelopeFor(body, schema = 1) {
  const sortedKeys = Object.keys(body).sort();
  return { schema, body, sha256: sha256(JSON.stringify(body, sortedKeys)) };
}

function fixedLine(line) {
  const bytes = Buffer.alloc(4096, 0x20);
  assert.ok(Buffer.byteLength(line, 'utf8') < bytes.length);
  bytes.write(`${line}\n`, 'utf8');
  return bytes;
}

const fixedEnvelope = (envelope) => fixedLine(JSON.stringify(envelope));

test('encodes all recipient states as fixed-size checksummed UTF-8 records', () => {
  assert.equal(RECIPIENT_RECORD_SCHEMA, 1);
  assert.equal(RECIPIENT_RECORD_BYTES, 4096);
  assert.deepEqual(RECIPIENT_STATES, ['preparing', 'enrolling', 'enrolled']);
  assert.equal(recipientHomePath(3), enrolling.home);

  // A version-7 or nil-variant id is still accepted: only the 8-4-4-4-12 lowercase hex shape is checked.
  const otherShape = { ...enrolled, workspace_uuid: '0190a1b2-c3d4-7e5f-0a1b-2c3d4e5f6a7b' };
  for (const body of [
    preparing, { ...preparing, workspace_uuid: workspaceUuid },
    enrolling, { ...enrolling, workspace_uuid: workspaceUuid }, enrolled, otherShape,
  ]) {
    const bytes = encodeRecipientRecord(body);
    assert.ok(Buffer.isBuffer(bytes));
    assert.equal(bytes.length, 4096);
    const newline = bytes.indexOf(0x0a);
    assert.deepEqual(JSON.parse(bytes.toString('utf8', 0, newline)), envelopeFor(body));
    assert.ok(bytes.subarray(newline + 1).every((byte) => byte === 0x20));
    assert.deepEqual(decodeRecipientRecord(bytes), { status: body.state, body });
  }
});

test('reports only null and undefined as missing', () => {
  assert.deepEqual(decodeRecipientRecord(null), { status: 'missing' });
  assert.deepEqual(decodeRecipientRecord(undefined), { status: 'missing' });
  assert.deepEqual(decodeRecipientRecord(Buffer.alloc(0)), { status: 'corrupt', reason: 'wrong record length' });
});

test('rejects damaged bytes with fixed reasons', () => {
  const intact = encodeRecipientRecord(enrolling);
  const changedBody = Buffer.from(intact);
  changedBody[changedBody.indexOf(enrolling.revision)] = 0x61;
  const badPadding = Buffer.from(intact);
  badPadding[badPadding.length - 1] = 0x09;
  const badUtf8 = Buffer.from(intact);
  badUtf8[badUtf8.indexOf(enrolling.revision)] = 0xff;

  const cases = [
    [intact.subarray(0, -1), 'wrong record length'],
    [Buffer.alloc(4096, 0x20), 'missing newline'],
    [badPadding, 'invalid padding'],
    [fixedLine('{'), 'invalid JSON'],
    [badUtf8, 'invalid JSON'],
    [changedBody, 'checksum mismatch'],
  ];
  for (const [bytes, reason] of cases) {
    assert.deepEqual(decodeRecipientRecord(bytes), { status: 'corrupt', reason });
  }
});

test('rejects malformed envelopes before reporting a schema as unsupported', () => {
  const envelope = envelopeFor(enrolling, 2);
  const { sha256: digest, ...withoutChecksum } = envelope;
  const cases = [
    [withoutChecksum, 'invalid envelope keys'],
    [{ ...envelope, extra: 'private-envelope-value' }, 'invalid envelope keys'],
    [{ ...envelope, schema: '2' }, 'invalid envelope fields'],
    [{ ...envelope, body: [] }, 'invalid envelope fields'],
    [{ ...envelope, sha256: 'invalid' }, 'invalid envelope fields'],
    [{ ...envelope, sha256: '0'.repeat(digest.length) }, 'checksum mismatch'],
  ];
  for (const [invalid, reason] of cases) {
    assert.deepEqual(decodeRecipientRecord(fixedEnvelope(invalid)), { status: 'corrupt', reason });
  }
});

test('rejects duplicate JSON keys even when the parsed values have a valid checksum', () => {
  const line = JSON.stringify(envelopeFor(enrolling));
  for (const duplicate of [
    line.replace('"schema":1', '"schema":2,"schema":1'),
    line.replace('"state":"enrolling"', '"st\\u0061te":"private-value","state":"enrolling"'),
  ]) {
    assert.deepEqual(decodeRecipientRecord(fixedLine(duplicate)), { status: 'corrupt', reason: 'duplicate JSON key' });
  }
});

test('rejects missing, extra, and state-specific keys despite a valid checksum', () => {
  for (const valid of [preparing, enrolling, enrolled]) {
    const invalid = Object.keys(valid).filter((key) => key !== 'state').map((key) => {
      const missingKey = { ...valid };
      delete missingKey[key];
      return missingKey;
    });
    invalid.push({ ...valid, extra: 'private-extra-value' });
    for (const key of ['rules_sha256', 'route', 'login_method', 'enrolled_at']) {
      if (!Object.hasOwn(valid, key)) invalid.push({ ...valid, [key]: enrolled[key] });
    }
    for (const body of invalid) {
      assert.deepEqual(decodeRecipientRecord(fixedEnvelope(envelopeFor(body))), {
        status: 'corrupt', reason: 'invalid body keys',
      });
      assert.throws(() => encodeRecipientRecord(body), TypeError);
    }
  }
});

test('rejects invalid field values in both directions without echoing them', () => {
  for (const body of [
    { ...enrolling, state: 'private-state-value' },
    { ...enrolling, revision: 'A'.repeat(32) },
    { ...enrolling, revision: '0'.repeat(32) + '\n' },
    { ...enrolling, updated_at: '2026-02-30T12:34:56Z' },
    { ...enrolling, updated_at: '2026-11-28T12:34:56+01:00' },
    { ...enrolled, workspace_uuid: workspaceUuid.toUpperCase() },
    { ...enrolled, workspace_uuid: '12345678-9abc-4def-8abc-123456789ab' },
    { ...enrolled, workspace_uuid: '123456789abc4def8abc123456789abc' },
    { ...enrolling, home: 'recipient/codex-home-0', generation: 0 },
    { ...enrolling, home: 'recipient/codex-home-03' },
    { ...enrolling, home: 'recipient\\codex-home-3' },
    { ...enrolling, generation: 4 },
    { ...enrolling, generation: '3' },
    { ...enrolling, generation: 3.5 },
    { ...enrolling, rules_sha256: 'A'.repeat(64) },
    { ...enrolling, rules_sha256: 'a'.repeat(63) },
    { ...enrolled, rules_sha256: 'g'.repeat(64) },
    { ...enrolled, rules_sha256: 'a'.repeat(64) + '\n' },
    { ...enrolled, route: 'private-route-value' },
    { ...enrolled, login_method: 'private-login-value' },
    { ...enrolled, enrolled_at: 'private-timestamp-value' },
  ]) {
    assert.deepEqual(decodeRecipientRecord(fixedEnvelope(envelopeFor(body))), {
      status: 'corrupt', reason: 'invalid body fields',
    });
    assert.throws(() => encodeRecipientRecord(body), { name: 'TypeError', message: 'invalid body fields' });
  }
});

test('reports a valid future schema after checking recursively sorted JSON', () => {
  assert.deepEqual(decodeRecipientRecord(fixedEnvelope(envelopeFor(enrolling, 2))), {
    status: 'unsupported', schema: 2,
  });
  const body = { z: [{ b: 1, a: 2 }], a: { 2: true, 10: false } };
  const checksum = sha256('{"a":{"10":false,"2":true},"z":[{"a":2,"b":1}]}');
  assert.deepEqual(decodeRecipientRecord(fixedEnvelope({ schema: 2, body, sha256: checksum })), {
    status: 'unsupported', schema: 2,
  });
});

test('encoding refuses a line too large for the fixed record', () => {
  const updated_at = `2026-11-28T12:34:56.${'1'.repeat(4096)}Z`;
  assert.throws(() => encodeRecipientRecord({ ...enrolling, updated_at }), RangeError);
});
