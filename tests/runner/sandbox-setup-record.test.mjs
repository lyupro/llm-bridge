import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SANDBOX_SETUP_FORMAT,
  SANDBOX_POSITIVE_FORMAT,
  SANDBOX_SETUP_MAX_BYTES,
  SANDBOX_SETUP_MAX_MODES,
  SANDBOX_SETUP_COOLDOWN_MS,
  pendingSandboxSetup,
  readySandboxSetup,
  cooldownSandboxSetup,
  parseSandboxSetup,
  decideSandboxSetup,
} from '../../src/home/lib/runner/sandbox-setup-record.mjs';

const now = Date.UTC(2026, 11, 16, 12);
const iso = (milliseconds) => new Date(milliseconds).toISOString();
const key = (n) => n.toString(16).padStart(64, '0');
const setupKey = key(1);
const modeKey = key(2);
const siblingKey = key(3);
const token = 'writer-1';
const base = { setupKey, token, now };
const fingerprint = { setupMarker: { size: 12, mtimeMs: 42.5 }, sandboxUsers: { size: 34, mtimeMs: 43 } };
const missingStamp = { ...fingerprint, setupMarker: 'missing' };
const observationAt = (time, witness = { status: 'observed' }) => ({
  outcome: 'alive', observedAt: iso(time), runFolder: 'test-run', witness,
});
const observation = observationAt(now);
const ready = (overrides = {}) => readySandboxSetup({ ...base, modeKey, fingerprint, observation, ...overrides });
const cooldown = (overrides = {}) => cooldownSandboxSetup({ ...base, retryAt: now + 120000, ...overrides });
const encode = (value) => Buffer.from(JSON.stringify(value), 'utf8');
const read = (value) => parseSandboxSetup(encode(value), setupKey);
const decide = (parsed, overrides = {}) => decideSandboxSetup({ parsed, now, modeKey, fingerprint, forceLive: false, ...overrides });
const live = (retained = {}) => ({ action: 'check', retained });

test('builders produce complete deterministic records in the two versioned formats', () => {
  assert.deepEqual([SANDBOX_SETUP_FORMAT, SANDBOX_POSITIVE_FORMAT, SANDBOX_SETUP_MAX_BYTES,
    SANDBOX_SETUP_MAX_MODES, SANDBOX_SETUP_COOLDOWN_MS], [1, 1, 65536, 8, 120000]);
  const pending = { format: 1, setupKey, token, at: iso(now), state: 'pending', retryAt: null, cooldownReason: null, positives: null };
  assert.deepEqual(pendingSandboxSetup(base), pending);
  assert.deepEqual(ready(), {
    ...pending, state: 'ready', positives: { format: 1, fingerprint, modes: { [modeKey]: observation } },
  });
  assert.deepEqual(ready({ observation: null }), { ...pending, state: 'ready' });
  assert.deepEqual(ready({ fingerprint: missingStamp }), { ...pending, state: 'ready' });
  assert.deepEqual(cooldown({ cooldownReason: 'future-deadline' }), {
    ...pending, state: 'cooldown', retryAt: iso(now + 120000), cooldownReason: 'future-deadline',
  });
  for (const record of [pending, ready(), cooldown()]) {
    assert.deepEqual(read(record), { kind: 'record', record });
  }
  assert.deepEqual(ready(), ready());
  assert.deepEqual(cooldown({ retryAt: iso(now + 120000) }), cooldown());
});

test('builders reject invalid arguments with TypeError', () => {
  for (const builder of [pendingSandboxSetup, readySandboxSetup, cooldownSandboxSetup]) {
    for (const invalid of [{ setupKey: 'short' }, { token: '' }, { token: undefined }, { now: '0' },
      { now: Infinity }, { now: 1e20 }, { cooldownReason: 123 }]) {
      assert.throws(() => builder({ ...base, modeKey, fingerprint, observation, retryAt: now, ...invalid }), TypeError);
    }
  }
  assert.throws(() => ready({ modeKey: 'short' }), TypeError);
  assert.throws(() => ready({ observation: undefined }), TypeError);
  assert.throws(() => ready({ fingerprint: { ...fingerprint, extra: true } }), TypeError);
  assert.throws(() => ready({ fingerprint: { ...fingerprint, setupMarker: { size: -1, mtimeMs: 1 } } }), TypeError);
  assert.throws(() => ready({ retained: { short: observation } }), TypeError);
  assert.throws(() => ready({ retained: { [siblingKey]: { ...observation, outcome: 'failed' } } }), TypeError);
  assert.throws(() => cooldown({ retryAt: undefined }), TypeError);
  assert.throws(() => cooldown({ retryAt: 'tomorrow' }), TypeError);
  assert.throws(() => cooldown({ retryAt: Infinity }), TypeError);
  assert.throws(() => pendingSandboxSetup({ ...base, token: 'x'.repeat(SANDBOX_SETUP_MAX_BYTES) }), TypeError);
});

test('parser checks the byte limit before decoding and distinguishes encoding and JSON failures', () => {
  assert.deepEqual(parseSandboxSetup(null, setupKey), { kind: 'missing' });
  assert.deepEqual(parseSandboxSetup(Buffer.alloc(SANDBOX_SETUP_MAX_BYTES + 1, 0xff), setupKey),
    { kind: 'unreadable', reason: 'too-large' });
  assert.deepEqual(parseSandboxSetup(Buffer.from([0xc3, 0x28]), setupKey),
    { kind: 'unreadable', reason: 'invalid-utf8' });
  const pending = encode(pendingSandboxSetup(base));
  const padded = Buffer.concat([pending, Buffer.alloc(SANDBOX_SETUP_MAX_BYTES - pending.length, 32)]);
  assert.equal(parseSandboxSetup(padded, setupKey).kind, 'record');
  assert.deepEqual(parseSandboxSetup(Buffer.concat([Buffer.from('\uFEFF', 'utf8'), pending]), setupKey),
    { kind: 'unreadable', reason: 'bom' });
  assert.deepEqual(parseSandboxSetup(Buffer.from('{'), setupKey), { kind: 'unreadable', reason: 'invalid-json' });
  assert.throws(() => parseSandboxSetup('null', setupKey), TypeError);
  assert.throws(() => parseSandboxSetup(null, 'short'), TypeError);
});

test('parser refuses malformed headers, other setup keys, unknown states and invalid times', () => {
  const pending = pendingSandboxSetup(base);
  for (const [invalid, reason] of [
    [null, 'invalid-record'],
    [[], 'invalid-record'],
    [{ ...pending, format: 2 }, 'invalid-record'],
    [{ ...pending, token: null }, 'invalid-record'],
    [{ ...pending, cooldownReason: 3 }, 'invalid-record'],
    [{ ...pending, cooldownReason: undefined }, 'invalid-record'],
    [{ ...pending, positives: undefined }, 'invalid-record'],
    [{ ...pending, setupKey: key(6) }, 'setup-key-mismatch'],
    [{ ...pending, state: 'running' }, 'unknown-state'],
    [{ ...pending, at: '2026-02-30T00:00:00Z' }, 'invalid-time'],
    [{ ...pending, at: '+999999-01-01T00:00:00.000Z' }, 'invalid-time'],
    [{ ...pending, at: now }, 'invalid-time'],
    [{ ...pending, retryAt: iso(now) }, 'invalid-time'],
    [{ ...cooldown(), retryAt: null }, 'invalid-time'],
    [{ ...cooldown(), retryAt: 'Infinity' }, 'invalid-time'],
  ]) {
    assert.deepEqual(read(invalid), { kind: 'unreadable', reason });
  }
  assert.equal(read({ ...pending, at: '2024-02-29T15:00:00+01:00' }).kind, 'record');
});

test('observations require a live outcome, valid ISO time, bounded run folder and bounded witness', () => {
  const invalid = [
    { outcome: 'blocked' }, { observedAt: '2026-12-16' }, { observedAt: '2025-02-29T00:00:00Z' },
    { runFolder: '' }, { runFolder: ' ' }, { runFolder: 'x'.repeat(1025) },
    { witness: [] }, { witness: { status: 'unknown' } }, { witness: { status: 'observed', detail: 'é'.repeat(2048) } },
  ];
  const record = ready();
  for (const fields of invalid) {
    const bad = { ...observation, ...fields };
    assert.throws(() => ready({ observation: bad }), TypeError);
    const positives = { ...record.positives, modes: { [modeKey]: bad } };
    assert.deepEqual(read({ ...record, positives }), { kind: 'record', record: { ...record, positives: null } });
  }
  const cycle = { status: 'observed' };
  cycle.self = cycle;
  assert.throws(() => ready({ observation: { ...observation, witness: cycle } }), TypeError);

  for (const status of ['observed', 'mismatch', 'no-python']) {
    const empty = { status, detail: '' };
    const length = 4096 - encode(empty).length;
    const witness = { ...empty, detail: 'x'.repeat(length) };
    const exact = { ...observation, runFolder: 'x'.repeat(1024), witness };
    assert.equal(encode(witness).length, 4096);
    assert.deepEqual(decide(read(ready({ observation: exact }))), { action: 'hit', observation: exact });
    assert.throws(() => ready({ observation: { ...exact, witness: { ...witness, detail: `${witness.detail}x` } } }), TypeError);
  }
});

test('unknown or malformed positives are dropped without changing the coordination header', () => {
  const record = ready();
  const { positives } = record;
  const nine = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [key(10 + i), observation]));
  for (const malformed of [
    { ...positives, format: 2 }, { ...positives, modes: [] }, { ...positives, modes: nine },
    { ...positives, fingerprint: missingStamp }, { ...positives, modes: { short: observation } }, 14,
  ]) {
    const parsed = read({ ...record, positives: malformed });
    assert.deepEqual(parsed, { kind: 'record', record: { ...record, positives: null } });
    assert.deepEqual(decide(parsed), live());
  }
  const active = cooldown();
  const parsed = read({ ...active, positives: { ...positives, format: 2 } });
  assert.deepEqual(parsed, { kind: 'record', record: active });
  assert.deepEqual(decide(parsed), { action: 'defer', retryAt: active.retryAt });
  assert.equal(read({ ...pendingSandboxSetup(base), positives }).record.positives, null);
});

test('publishing a ninth mode evicts by timestamp then key and reserves the new mode', () => {
  const retained = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [key(10 + i), observation]));
  retained[key(17)] = observationAt(now - 1);
  assert.equal(Object.keys(ready({ retained }).positives.modes).length, SANDBOX_SETUP_MAX_MODES);
  const droppedByTime = ready({ retained, observation: observationAt(now - 1000) }).positives.modes;
  assert.equal(Object.hasOwn(droppedByTime, key(17)), false);
  assert.equal(Object.hasOwn(droppedByTime, modeKey), true);

  retained[key(17)] = observation;
  const droppedByKey = ready({ retained }).positives.modes;
  assert.equal(Object.hasOwn(droppedByKey, key(10)), false);
  assert.equal(Object.hasOwn(retained, key(10)), true);
  const replaced = ready({ retained: { ...retained, [modeKey]: observationAt(now - 9999) } });
  assert.deepEqual(replaced.positives.modes[modeKey], observation);
  assert.deepEqual(ready({ retained }), ready({ retained: Object.fromEntries(Object.entries(retained).reverse()) }));
});

test('a hit requires the current mode, full matching metadata, present time and no forced check', () => {
  const sibling = observationAt(now - 1);
  const retained = { [siblingKey]: sibling };
  const parsed = read(ready({ retained }));
  assert.deepEqual(decide(parsed), { action: 'hit', observation });
  assert.deepEqual(decide(parsed, { modeKey: key(10) }), live({ ...retained, [modeKey]: observation }));
  assert.deepEqual(decide(parsed, { forceLive: true }), live());
  assert.deepEqual(decide(parsed, { fingerprint: missingStamp }), live());
  assert.deepEqual(decide(parsed, { fingerprint: {} }), live());
  for (const [name, field] of [['setupMarker', 'size'], ['sandboxUsers', 'mtimeMs']]) {
    const changed = { ...fingerprint, [name]: { ...fingerprint[name], [field]: fingerprint[name][field] + 1 } };
    assert.deepEqual(decide(parsed, { fingerprint: changed }), live());
  }
  const future = observationAt(now + 1);
  const tooEarly = read(ready({ observation: future, retained: { ...retained, [key(10)]: future } }));
  assert.deepEqual(decide(tooEarly), live(retained));
  assert.deepEqual(decide(tooEarly, { now: now + 1 }), { action: 'hit', observation: future });
  assert.deepEqual(decide(read(ready({ observation: null }))), live());
});

test('missing and expired state check, while active cooldown always defers', () => {
  assert.deepEqual(decide(parseSandboxSetup(null, setupKey)), live());
  for (const retryAt of [now - 1, now]) {
    assert.deepEqual(decide(read(cooldown({ retryAt }))), live());
  }
  for (const retryAt of [now + 1, now + 120000]) {
    assert.deepEqual(decide(read(cooldown({ retryAt })), { forceLive: true }), { action: 'defer', retryAt: iso(retryAt) });
  }
});

test('abandoned pending and unreadable bytes start a cooldown from the supplied time', () => {
  const pending = read(pendingSandboxSetup(base));
  const retryAt = iso(now + 120000);
  assert.deepEqual(decide(pending, { forceLive: true }), { action: 'anchor', reason: 'abandoned-pending', retryAt });
  const bad = parseSandboxSetup(Buffer.from('{'), setupKey);
  assert.deepEqual(decide(bad), { action: 'anchor', reason: 'invalid-json', retryAt });
});

test('a far-future deadline is repaired once and a second clock shift permits a live check', () => {
  const anchor = decide(read(cooldown({ retryAt: now + 120001 })));
  assert.deepEqual(anchor, { action: 'anchor', reason: 'future-deadline', retryAt: iso(now + 120000) });
  const repaired = read(cooldown({ retryAt: anchor.retryAt, cooldownReason: anchor.reason }));
  assert.deepEqual(decide(repaired), { action: 'defer', retryAt: anchor.retryAt });
  assert.deepEqual(decide(repaired, { now: now - 1 }), live());
});

test('all decisions are repeatable and leave the parsed inputs alone', () => {
  const records = [parseSandboxSetup(null, setupKey), read(ready()), read(ready({ observation: null })),
    read(pendingSandboxSetup(base)), read(cooldown()), { kind: 'unreadable', reason: 'invalid-json' }];
  for (const parsed of records) {
    const before = structuredClone(parsed);
    assert.deepEqual(decide(parsed), decide(structuredClone(parsed)));
    assert.deepEqual(parsed, before);
  }
});
