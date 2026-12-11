import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isWindowsSid, parseWindowsSddl } from '../src/home/lib/windows-sddl.mjs';

const USER = 'S-1-5-21-1-2-3-1001';
const GROUP = 'S-1-5-21-1-2-3-513';
const TRUSTED_INSTALLER = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';

test('parses the protected default profile folder DACL in ACE order', () => {
  const sddl = `O:${USER}G:${GROUP}D:P(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${USER})`;
  assert.deepEqual(parseWindowsSddl(sddl), {
    ok: true,
    owner: USER,
    group: GROUP,
    dacl: {
      flags: ['P'],
      aces: ['S-1-5-18', 'S-1-5-32-544', USER].map((sid) => ({
        type: 'A', flags: ['OI', 'CI', 'ID'], accessMask: 0x1f01ff, sid,
      })),
    },
  });
});

test('preserves inherit-only on the default root grants and expands the combined rights', () => {
  const sddl = `O:${TRUSTED_INSTALLER}G:SYD:PARAI(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)`;
  assert.deepEqual(parseWindowsSddl(sddl), {
    ok: true,
    owner: TRUSTED_INSTALLER,
    group: 'S-1-5-18',
    dacl: {
      flags: ['P', 'AR', 'AI'],
      aces: [
        { type: 'A', flags: ['OI', 'CI', 'IO'], accessMask: 0x1301bf, sid: 'S-1-5-11' },
        { type: 'A', flags: [], accessMask: 0x4, sid: 'S-1-5-11' },
      ],
    },
  });
});

test('normalizes well-known trustee aliases, including both long CREATOR OWNER forms', () => {
  const sddl = 'O:BAG:BUD:(A;;FR;;;WD)(A;CIIO;FA;;;CO)(A;CIIO;FA;;;CREATOR OWNER)'
    + '(A;CIIO;FA;;;CREATOR_OWNER)(A;;RC;;;OW)(A;;FR;;;AC)(A;;FR;;;S-1-5-32-545)'
    + '(A;;FR;;;AS)(A;;FR;;;SS)(A;;FR;;;UD)(A;;FR;;;SH)';
  const parsed = parseWindowsSddl(sddl);
  assert.equal(parsed.owner, 'S-1-5-32-544');
  assert.equal(parsed.group, 'S-1-5-32-545');
  assert.deepEqual(parsed.dacl.aces.map((ace) => ace.sid), [
    'S-1-1-0', 'S-1-3-0', 'S-1-3-0', 'S-1-3-0', 'S-1-3-4', 'S-1-15-2-1', 'S-1-5-32-545',
    'S-1-18-1', 'S-1-18-2', 'S-1-5-84-0-0-0-0-0', 'S-1-5-32-585',
  ]);
});

test('parses file, standard, directory-service and registry rights as Windows access bits', () => {
  const rights = {
    GA: 0x1f01ff, GR: 0x120089, GW: 0x120116, GX: 0x1200a0,
    RC: 0x20000, SD: 0x10000, WD: 0x40000, WO: 0x80000,
    RP: 0x10, WP: 0x20, CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, LO: 0x80, DT: 0x40, CR: 0x100,
    FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0,
    KA: 0xf003f, KR: 0x20019, KW: 0x20006, KX: 0x20019,
  };
  for (const [token, expected] of Object.entries(rights)) {
    const parsed = parseWindowsSddl(`D:(A;;${token};;;SY)`);
    assert.equal(parsed.dacl.aces[0].accessMask, expected, token);
  }
});

test('preserves file-specific hex masks and expands generic bits in unsigned hex masks', () => {
  for (const [rights, expected] of [
    ['', 0], ['0x0', 0], ['0x1200a9', 0x1200a9], ['0x80000000', 0x120089], ['0x40010000', 0x130116],
    ['0x20000000', 0x1200a0], ['0x10000000', 0x1f01ff], ['0xE0080000', 0x1a01bf],
  ]) {
    const parsed = parseWindowsSddl(`D:(A;;${rights};;;WD)`);
    assert.equal(parsed.dacl.aces[0].accessMask, expected, rights);
  }
});

test('keeps a deny ACE distinct and recognizes all supported ACE flags', () => {
  const parsed = parseWindowsSddl('O:SYD:(D;CIOINPIOIDSAFA;WD;;;BU)');
  assert.deepEqual(parsed.dacl.aces, [
    { type: 'D', flags: ['CI', 'OI', 'NP', 'IO', 'ID', 'SA', 'FA'], accessMask: 0x40000, sid: 'S-1-5-32-545' },
  ]);
});

test('distinguishes a missing DACL, an empty ACL and a null DACL', () => {
  assert.deepEqual(parseWindowsSddl('O:SYG:BA'), { ok: false, reason: 'missing-dacl' });
  assert.deepEqual(parseWindowsSddl('D:NO_ACCESS_CONTROL'), { ok: false, reason: 'null-dacl' });
  assert.deepEqual(parseWindowsSddl('O:SYD:PNO_ACCESS_CONTROL'), { ok: false, reason: 'null-dacl' });
  assert.deepEqual(parseWindowsSddl('O:SYD:'), { ok: true, owner: 'S-1-5-18', group: null, dacl: { flags: [], aces: [] } });
});

test('classifies object and conditional ACEs as unsupported', () => {
  const guid = 'ab721a53-1e2f-11d0-9819-00aa0040529b';
  for (const ace of [
    `(OA;CI;CR;${guid};;AU)`, '(OD;;RC;;;SY)', '(ZA;;FR;;;WD;(@User.Enabled == 1))',
    '(XA;OICI;FR;;;WD;((@User.Department == "S:Finance") && (@Device.Managed == 1)))',
    '(XD;;FW;;;AN;(Member_of {SID(BA)}))',
  ]) {
    assert.deepEqual(parseWindowsSddl('O:SYD:' + ace), { ok: false, reason: 'unsupported-ace-type' });
  }
});

test('rejects unknown tokens and malformed descriptors without partial acceptance', () => {
  for (const [sddl, reason] of [
    [null, 'malformed-sddl'], ['junkO:SYD:', 'malformed-sddl'], ['O:SYD:(A;;FR;;;WD', 'malformed-sddl'],
    ['O:SYD:(A;;FR;;;WD))', 'malformed-sddl'], ['D:(A;;GR;;AU)', 'malformed-sddl'],
    ['O:SYD:D:', 'malformed-sddl'], ['O:SYD:NO_ACCESS_CONTROL(A;;FR;;;AU)', 'malformed-sddl'],
    ['D:(A;;FR;guid;;WD)', 'malformed-sddl'], ['O:SYD:PAZ', 'unknown-dacl-flag'],
    ['D:(ZZ;;FR;;;WD)', 'unknown-ace-type'], ['D:(A;CIZ;FR;;;WD)', 'unknown-ace-flag'],
    ['D:(A;;FRZZ;;;WD)', 'unknown-rights'], ['D:(A;;0x100000000;;;WD)', 'unknown-rights'],
    ['D:(A;;0xG;;;WD)', 'unknown-rights'], ['D:(A;;FR;;;ZZ)', 'unknown-trustee'],
    ['D:(A;;FR;;;DA)', 'unknown-trustee'], ['D:(A;;FR;;;S-1-5-4294967296)', 'unknown-trustee'],
    ['D:(A;;FR;;;WD)S:(AU;SA;FR;;;WD)', 'unsupported-sacl'],
  ]) {
    assert.deepEqual(parseWindowsSddl(sddl), { ok: false, reason }, sddl);
  }
});

test('validates literal SIDs without resolving a machine or domain', () => {
  for (const sid of [USER, TRUSTED_INSTALLER, 'S-1-5-4294967295', 'S-1-0x010000000000-1']) {
    assert.equal(isWindowsSid(sid), true, sid);
  }
  for (const sid of [null, 'SY', 'S-1-5-', 'S-1-5-01', 'S-1-4294967296-1', 'S-1-5' + '-1'.repeat(16)]) {
    assert.equal(isWindowsSid(sid), false, sid);
  }
});
