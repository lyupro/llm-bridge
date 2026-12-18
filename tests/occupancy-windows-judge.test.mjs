import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OCCUPANCY_STORAGE_REASONS } from '../src/home/lib/occupancy-volume.mjs';
import { judgeWindowsStorage } from '../src/home/lib/occupancy-windows-judge.mjs';

const USER = 'S-1-5-21-1-2-3-1001';
const TRUSTED_INSTALLER = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';
const ROOT = 'C:\\';
const USERS = 'C:\\Users';
const PROFILE = 'C:\\Users\\account';
const STATE = PROFILE + '\\.lyupro';
const STORE = STATE + '\\occupancy';
const CHAIN = [STORE, STATE, PROFILE, USERS, ROOT].map((path, index) => ({ path, dev: '1', ino: String(index) }));
const STORE_ACL = `O:${USER}G:BUD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER})(A;;0x1200a9;;;AU)`;
const PARENT_ACL = 'O:SYG:SYD:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FR;;;BU)';
const ROOT_ACL = `O:${TRUSTED_INSTALLER}G:SYD:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICIIO;FA;;;CO)`
  + '(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)';

function fixture() {
  return {
    requested: STORE,
    userSid: USER,
    components: [
      { path: STORE, attributes: 0x10, sddl: STORE_ACL },
      { path: STATE, attributes: 0x10, sddl: PARENT_ACL },
      { path: PROFILE, attributes: 0x10, sddl: PARENT_ACL },
      { path: USERS, attributes: 0x10, sddl: PARENT_ACL },
      { path: ROOT, attributes: 0x10, sddl: ROOT_ACL },
    ],
    disk: { fileSystem: 'NTFS', driveType: 3, volumeSerial: 'A8C3D032' },
    shellFolders: { 'Local AppData': PROFILE + '\\AppData\\Local', Personal: PROFILE + '\\Documents' },
    syncRoots: [],
    profile: { roaming: false, status: 0 },
  };
}

function judge(facts, chain = CHAIN) {
  return judgeWindowsStorage(facts, { requestedPath: STORE, chain });
}

function assertRefusal(facts, reason, rule, componentPath = null, chain = CHAIN) {
  const result = judge(facts, chain);
  assert.equal(OCCUPANCY_STORAGE_REASONS.includes(reason), true);
  assert.equal(result.ok, false);
  assert.equal(result.reason, reason);
  assert.equal(result.evidence.rule, rule);
  assert.equal(result.evidence.componentPath, componentPath);
  assert.deepEqual(JSON.parse(JSON.stringify(result.evidence)), result.evidence);
  return result.evidence;
}

test('accepts the default-host chain and reports only the known disk evidence', () => {
  const facts = fixture();
  const original = structuredClone(facts);
  assert.deepEqual(judge(facts), {
    ok: true,
    evidence: { ...facts.disk, componentPath: null, rule: null },
  });
  assert.deepEqual(facts, original);
});

test('accepts a case-different path echo and normalized path separators on NTFS', () => {
  const facts = fixture();
  facts.requested = 'c:/USERS//Account/.LYUPRO/OCCUPANCY/';
  facts.components[1].path = 'c:/Users/account/.LYUPRO/';
  assert.equal(judge(facts).ok, true);
});

test('D53 refuses ReFS regardless of letter case', () => {
  for (const fileSystem of ['ReFS', 'REFS', 'refs']) {
    const facts = fixture();
    facts.disk.fileSystem = fileSystem;
    assert.equal(assertRefusal(facts, 'storage-unsupported', 'file-system').fileSystem, fileSystem);
  }
});

test('accepts an exact chain with differently cased component paths', () => {
  const facts = fixture();
  for (const component of facts.components) component.path = component.path.toUpperCase();
  assert.equal(judge(facts).ok, true);
});

test('rejects unknown, missing, or mistyped facts before classifying a drive', () => {
  for (const change of [
    (facts) => { facts.extra = true; },
    (facts) => { delete facts.requested; },
    (facts) => { facts.requested = 1; },
    (facts) => { facts.userSid = 'SY'; },
    (facts) => { facts.userSid = 'S-1-5-nope'; },
    (facts) => { facts.components = []; },
    (facts) => { facts.components = {}; },
    (facts) => { delete facts.components[2]; },
    (facts) => { facts.components[3].extra = 1; },
    (facts) => { delete facts.components[0].sddl; },
    (facts) => { facts.components[0].sddl = null; },
    (facts) => { facts.components[0].path = 12; },
    (facts) => { facts.components[0].attributes = '16'; },
    (facts) => { facts.components[0].attributes = 1.5; },
    (facts) => { facts.components[0].attributes = 2 ** 32; },
    (facts) => { facts.disk.extra = 1; },
    (facts) => { facts.disk.fileSystem = null; },
    (facts) => { facts.disk.driveType = '3'; },
    (facts) => { facts.disk.volumeSerial = 0xA8C3D032; },
    (facts) => { delete facts.disk.volumeSerial; },
    (facts) => { facts.shellFolders = []; },
    (facts) => { facts.shellFolders.Personal = false; },
    (facts) => { facts.syncRoots = 'C:\\OneDrive'; },
    (facts) => { facts.syncRoots = [false]; },
    (facts) => { facts.profile.extra = 1; },
    (facts) => { facts.profile.roaming = 0; },
    (facts) => { facts.profile.status = -1; },
  ]) {
    const facts = fixture();
    facts.disk.driveType = 4;
    change(facts);
    assert.deepEqual(assertRefusal(facts, 'storage-unverified', 'schema'), {
      fileSystem: null, driveType: null, volumeSerial: null, componentPath: null, rule: 'schema',
    });
  }
});

test('requires a matching drive-qualified requested path before judging the disk', () => {
  const facts = fixture();
  facts.disk.driveType = 4;
  for (const path of [STORE + '-backup', STATE + '\\other\\..\\occupancy', '\\\\server\\share\\store']) {
    facts.requested = path;
    assertRefusal(facts, 'storage-unverified', 'requested-path');
  }
  const result = judgeWindowsStorage(fixture(), {});
  assert.equal(result.reason, 'storage-unverified');
  assert.equal(result.evidence.rule, 'requested-path');
});

test('classifies drive type before the filesystem or component attributes', () => {
  for (const [driveType, reason] of [
    [4, 'storage-remote'], [2, 'storage-unsupported'], [5, 'storage-unsupported'], [6, 'storage-unsupported'],
    [0, 'storage-unverified'], [1, 'storage-unverified'], [7, 'storage-unverified'],
  ]) {
    const facts = fixture();
    facts.disk.driveType = driveType;
    facts.disk.fileSystem = 'FAT32';
    facts.components[1].attributes |= 0x400;
    assert.equal(assertRefusal(facts, reason, 'drive-type').driveType, driveType);
  }
});

test('refuses another filesystem before looking for reparse points', () => {
  const facts = fixture();
  facts.disk.fileSystem = 'exFAT';
  facts.components[1].attributes |= 0x400;
  assert.equal(assertRefusal(facts, 'storage-unsupported', 'file-system').fileSystem, 'exFAT');
});

test('refuses a fixed NTFS drive with missing serial evidence', () => {
  const facts = fixture();
  facts.disk.volumeSerial = '';
  assert.equal(assertRefusal(facts, 'storage-unverified', 'volume-serial').volumeSerial, null);
});

test('refuses a skipped, duplicated, unrelated, or incomplete component chain', () => {
  for (const [change, path] of [
    [(facts) => facts.components.splice(0, 4), ROOT],
    [(facts) => facts.components.shift(), STATE],
    [(facts) => facts.components.splice(1, 1), PROFILE],
    [(facts) => facts.components.splice(1, 0, facts.components[0]), STORE],
    [(facts) => { facts.components[0].path = STORE + '-backup'; }, STORE + '-backup'],
    [(facts) => facts.components.pop(), ROOT],
    [(facts) => facts.components.push(facts.components.at(-1)), ROOT],
    [(facts) => facts.components.reverse(), ROOT],
  ]) {
    const facts = fixture();
    change(facts);
    assertRefusal(facts, 'storage-unverified', 'component-chain', path);
  }
});

test('requires a nonempty live chain with valid path entries', () => {
  for (const chain of [undefined, [], {}, [null], ['C:\\'], Array(CHAIN.length)]) {
    const options = chain === undefined ? { requestedPath: STORE } : { requestedPath: STORE, chain };
    const result = judgeWindowsStorage(fixture(), options);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'storage-unverified');
    assert.equal(result.evidence.rule, 'component-chain');
    assert.equal(result.evidence.componentPath, STORE);
  }
});

test('refuses invalid ancestry even when both sets of paths agree', () => {
  for (const [indexes, path] of [
    [[0, 2, 3, 4], PROFILE], [[0, 2, 1, 3, 4], PROFILE], [[0, 1, 2, 3], 'c:\\'],
  ]) {
    const facts = fixture();
    facts.components = indexes.map((index) => facts.components[index]);
    assertRefusal(facts, 'storage-unverified', 'component-chain', path, indexes.map((index) => CHAIN[index]));
  }

  const facts = fixture();
  facts.components[0].path = STORE + '-backup';
  const chain = [{ ...CHAIN[0], path: facts.components[0].path }, ...CHAIN.slice(1)];
  assertRefusal(facts, 'storage-unverified', 'component-chain', chain[0].path, chain);
});

test('a reparse ancestor wins over sync attributes or registrations', () => {
  const facts = fixture();
  facts.components[0].attributes |= 0x1000;
  facts.components[2].attributes |= 0x400;
  facts.syncRoots.push(STORE);
  assertRefusal(facts, 'storage-redirected', 'reparse-point', PROFILE);
});

for (const attribute of [0x1000, 0x80000, 0x100000, 0x40000, 0x400000]) {
  test(`treats component attribute 0x${attribute.toString(16)} as synced`, () => {
    const facts = fixture();
    facts.components[1].attributes |= attribute;
    facts.syncRoots.push(STORE);
    assertRefusal(facts, 'storage-synced', 'sync-attributes', STATE);
  });
}

test('ignores registered roots on other volumes, at siblings, and inside the store', () => {
  const facts = fixture();
  facts.syncRoots.push('C:\\OneDrive', STORE + '-backup', STORE + '\\child', 'D:\\', '\\\\server\\share');
  facts.shellFolders.Personal = STATE + '-redirected';
  assert.equal(judge(facts).ok, true);
});

for (const root of [STORE, 'c:/USERS/account/.LYUPRO/', ROOT]) {
  test(`refuses a sync root containing the requested path (${root})`, () => {
    const facts = fixture();
    facts.syncRoots.push(root);
    assertRefusal(facts, 'storage-synced', 'sync-root', root);
  });
}

test('refuses when an effective User Shell Folders path contains the requested path', () => {
  const facts = fixture();
  facts.shellFolders.Personal = 'C:/users/ACCOUNT/.LYUPRO';
  facts.components[0].sddl = 'invalid';
  assertRefusal(facts, 'storage-synced', 'shell-folder', facts.shellFolders.Personal);
});

test('refuses sync or shell folder entries whose paths cannot be evaluated', () => {
  const registered = fixture();
  registered.syncRoots.push('C:relative');
  assertRefusal(registered, 'storage-unverified', 'sync-root');
  const redirected = fixture();
  redirected.shellFolders.Personal = '%USERPROFILE%\\Documents';
  assertRefusal(redirected, 'storage-unverified', 'shell-folder');
});

for (const profile of [{ roaming: true, status: 0 }, { roaming: false, status: 1 }, { roaming: false, status: 6 }]) {
  test(`refuses a roaming or temporary profile (${JSON.stringify(profile)})`, () => {
    const facts = fixture();
    facts.profile = profile;
    facts.components[0].sddl = 'O:SYD:NO_ACCESS_CONTROL';
    assertRefusal(facts, 'storage-synced', 'profile');
  });
}

test('applies ancestor rights to the nearest existing component when the store is absent', () => {
  const facts = fixture();
  const chain = CHAIN.slice(1);
  facts.components.shift();
  facts.components[0].sddl += '(A;;GW;;;AU)';
  assert.equal(judge(facts, chain).ok, true);
  facts.components[0].sddl += '(A;;DT;;;AU)';
  assertRefusal(facts, 'storage-not-private', 'forbidden-grant', STATE, chain);
});

test('allows store ownership by the user, SYSTEM, or Administrators', () => {
  for (const owner of [USER, 'SY', 'BA']) {
    const facts = fixture();
    facts.components[0].sddl = STORE_ACL.replace(`O:${USER}`, `O:${owner}`);
    assert.equal(judge(facts).ok, true);
  }
});

test('refuses a foreign owner on the store or an ancestor and limits TrustedInstaller to ancestors', () => {
  for (const [index, owner] of [[0, 'BU'], [0, TRUSTED_INSTALLER], [2, 'S-1-5-21-1-2-3-1002']]) {
    const facts = fixture();
    const component = facts.components[index];
    component.sddl = `O:${owner}D:(A;;FR;;;SY)`;
    assertRefusal(facts, 'storage-not-private', 'foreign-owner', component.path);
  }
});

test('refuses every foreign write-class grant on the store', () => {
  for (const rights of ['0x2', '0x4', '0x10', '0x100', 'SD', 'DT', 'WD', 'WO', 'GW', 'GA', 'FW', 'FA', '0x40000000']) {
    const facts = fixture();
    facts.components[0].sddl += `(A;ID;${rights};;;AU)`;
    assertRefusal(facts, 'storage-not-private', 'forbidden-grant', STORE);
  }
});

test('refuses foreign replacement and takeover grants on any ancestor', () => {
  for (const rights of ['SD', 'DT', 'WD', 'WO', 'GA', '0x10000000']) {
    const facts = fixture();
    facts.components[2].sddl += `(A;;${rights};;;AU)`;
    assertRefusal(facts, 'storage-not-private', 'forbidden-grant', PROFILE);
  }
  const facts = fixture();
  facts.components.at(-1).sddl += `(A;;SD;;;${TRUSTED_INSTALLER})`;
  assertRefusal(facts, 'storage-not-private', 'forbidden-grant', ROOT);
});

test('allows inherit-only write grants and foreign read or execute on the store itself', () => {
  const facts = fixture();
  facts.components[0].sddl += '(A;OICIIO;GA;;;WD)(A;;FRFX;;;BU)(A;;GRGX;;;AU)';
  facts.components[1].sddl += '(A;;GW;;;AU)';
  assert.equal(judge(facts).ok, true);
});

test('treats a null DACL as non-private', () => {
  const facts = fixture();
  facts.components[2].sddl = 'O:SYD:NO_ACCESS_CONTROL';
  assertRefusal(facts, 'storage-not-private', 'null-dacl', PROFILE);
});

test('refuses uncertain DACL evidence before checking ownership or grants on that component', () => {
  for (const [sddl, rule] of [
    ['O:SY', 'missing-dacl'], ['D:(A;;FR;;;WD)', 'missing-owner'],
    ['O:BUD:(A;;GW;;;AU)(D;CIIO;FR;;;WD)', 'deny-ace'],
    ['O:BUD:(OA;;CR;ab721a53-1e2f-11d0-9819-00aa0040529b;;AU)', 'unsupported-ace-type'],
    ['O:SYD:(XA;;FR;;;WD;(@User.Enabled == 1))', 'unsupported-ace-type'],
    ['O:SYD:(A;;FZZ;;;WD)', 'unknown-rights'], ['O:SYD:(A;;FR;;;WD', 'malformed-sddl'],
  ]) {
    const facts = fixture();
    facts.components[3].sddl = sddl;
    assertRefusal(facts, 'storage-unverified', rule, USERS);
  }
});
