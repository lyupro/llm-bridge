import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gitReadDeliveryPermission, readGitReadDelivery } from '../../src/home/lib/runner/git-read-delivery.mjs';

const homeId = 'preflight-home';
const enabled = { enabled: true, preflight_outcome: 'ok', preflight_home_id: homeId };
const disabled = { ...enabled, enabled: false };
const record = { homeId };
const read = (delivery) => readGitReadDelivery({ git_read: { delivery } }, record);

test('permission requires the explicit delivery switch and the same preflight home', () => {
  const preflight = { outcome: 'ok', homeId };
  assert.deepEqual(gitReadDeliveryPermission({ delivery: true, preflight }), enabled);
  for (const delivery of [false, undefined, 'true', 1]) {
    assert.deepEqual(gitReadDeliveryPermission({ delivery, preflight }), disabled);
  }
});

for (const [label, preflight, outcome] of [
  ['skipped', { outcome: 'skipped', homeId }, 'skipped'],
  ['refused', { outcome: 'refused', homeId }, 'refused'],
  ['thrown error', new Error('preflight failed'), 'exception'],
  ['unrecognized result', { outcome: 'other', homeId }, 'unknown'],
  ['missing result', undefined, 'unknown'],
]) {
  test(`permission is disabled for ${label}`, () => {
    assert.deepEqual(gitReadDeliveryPermission({ delivery: true, preflight }), {
      enabled: false, preflight_outcome: outcome, preflight_home_id: null,
    });
  });
}

test('successful preflight without a usable home ID cannot enable delivery', () => {
  for (const value of [undefined, null, '', 1]) {
    const preflight = { outcome: 'ok', homeId: value };
    assert.deepEqual(gitReadDeliveryPermission({ delivery: true, preflight }), {
      ...disabled, preflight_home_id: null,
    });
  }
});

test('missing binding, missing permission and disabled permission are silent', () => {
  for (const order of [{}, { git_read: null }, { git_read: {} }, { git_read: { delivery: null } }]) {
    assert.deepEqual(readGitReadDelivery(order, record), { deliver: false });
  }
  assert.deepEqual(read({ ...disabled, preflight_home_id: 'different-home' }), { deliver: false });
  assert.deepEqual(read({ ...disabled, preflight_home_id: null }), { deliver: false });
  for (const outcome of ['skipped', 'refused', 'exception', 'unknown']) {
    assert.deepEqual(read({ ...disabled, preflight_outcome: outcome, preflight_home_id: null }), { deliver: false });
  }
});

for (const [label, delivery, field] of [
  ['string', 'yes', 'delivery'],
  ['boolean', false, 'delivery'],
  ['array', [], 'delivery'],
  ['non-plain object', new Date(), 'delivery'],
  ['extra field', { ...disabled, 'extra\nline': true }, 'unknown field'],
  ['missing enabled flag', {}, 'enabled'],
  ['non-boolean enabled flag', { ...enabled, enabled: 'true' }, 'enabled'],
  ['missing outcome', { enabled: false, preflight_home_id: null }, 'preflight_outcome'],
  ['non-string outcome', { ...disabled, preflight_outcome: 1 }, 'preflight_outcome'],
  ['unknown outcome spelling', { ...disabled, preflight_outcome: 'OK' }, 'preflight_outcome'],
  ['enabled with non-ok outcome', { ...enabled, preflight_outcome: 'skipped', preflight_home_id: null }, 'preflight_outcome'],
  ['missing home ID', { enabled: true, preflight_outcome: 'ok' }, 'preflight_home_id'],
  ['null home ID with delivery enabled', { ...enabled, preflight_home_id: null }, 'preflight_home_id'],
  ['empty home ID', { ...enabled, preflight_home_id: '' }, 'preflight_home_id'],
  ['non-string home ID', { ...disabled, preflight_home_id: 1 }, 'preflight_home_id'],
  ['home ID without successful preflight', { ...disabled, preflight_outcome: 'refused' }, 'preflight_home_id'],
]) {
  test(`malformed permission denies delivery with a one-line field note for ${label}`, () => {
    const { deliver, note } = read(delivery);
    assert.equal(deliver, false);
    assert.ok(note.includes('git_read.delivery'));
    assert.ok(note.includes(field));
    assert.doesNotMatch(note, /[\r\n]/);
    assert.ok(note.length <= 300);
  });
}

test('enabled permission delivers only when the binding home ID matches', () => {
  assert.deepEqual(read(enabled), { deliver: true });
  assert.throws(() => readGitReadDelivery({ git_read: { delivery: enabled } }, { homeId: 'binding-home' }),
    /preflight-home.*binding-home/);
});
