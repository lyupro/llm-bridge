import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOccupancyEvidence, checkOccupancyEvidence } from '../src/home/lib/occupancy-evidence.mjs';
import { judgeWindowsStorage } from '../src/home/lib/occupancy-windows-judge.mjs';

const DAY_MS = 86_400_000;
const BOOT_TOLERANCE_MS = 30_000;

function fixture() {
  const homedir = 'C:\\Users\\Ada';
  const root = homedir + '\\occupancy';
  const dev = '1096752739'; // Windows reports this device as hexadecimal 415F1E63.
  const chain = [root, homedir, 'C:\\Users', 'C:\\'].map((path, index) => ({ path, dev, ino: String(index + 1) }));
  const userSid = 'S-1-5-21-111-222-333-1001';
  const sddl = 'O:' + userSid + 'D:(A;;FA;;;' + userSid + ')(A;;FA;;;SY)';
  const facts = {
    requested: root,
    userSid,
    components: chain.map(({ path }) => ({ path, attributes: 16, sddl })),
    disk: { fileSystem: 'NTFS', driveType: 3, volumeSerial: '415F1E63' },
    shellFolders: { Personal: homedir + '\\Documents' },
    syncRoots: [],
    profile: { roaming: false, status: 0 },
  };
  const bootTimeMs = 1_798_000_000_000;
  const issuedAtMs = bootTimeMs + 60_000;
  const options = {
    platform: 'win32', root, account: { username: 'Ada', homedir }, chain, scriptDigest: 'a'.repeat(64), bootTimeMs,
  };
  const input = { ...options, facts, issuedAtMs };
  return { input, record: buildOccupancyEvidence(input), live: { ...options, nowMs: issuedAtMs + 1000 } };
}

test('builds a frozen snapshot of the raw facts and re-judges them on each use', (t) => {
  const { input, record, live } = fixture();
  assert.deepEqual(record, { format: 'llm-bridge-occupancy-evidence', version: 1, ...input });
  assert.ok([record, record.account, record.chain, record.chain[0], record.facts, record.facts.disk,
    record.facts.components, record.facts.components[0], record.facts.shellFolders, record.facts.syncRoots,
    record.facts.profile].every(Object.isFrozen));
  assert.notEqual(record.account, input.account);
  assert.notEqual(record.chain[0], input.chain[0]);
  assert.notEqual(record.facts.disk, input.facts.disk);

  const judge = t.mock.fn(judgeWindowsStorage);
  const result = checkOccupancyEvidence(record, { ...live, judge });
  assert.deepEqual(result, { state: 'usable', facts: input.facts });
  assert.equal(result.facts, record.facts);
  assert.deepEqual(checkOccupancyEvidence(record, { ...live, judge }), result);
  assert.equal(judge.mock.callCount(), 2);
  assert.deepEqual(judge.mock.calls[0].arguments, [record.facts, { requestedPath: live.root, chain: live.chain }]);
});

test('requires ACL facts for the store row even when every ancestor is present', () => {
  const { input, record, live } = fixture();
  const facts = { ...input.facts, components: input.facts.components.slice(1) };
  const incomplete = buildOccupancyEvidence({ ...input, facts });
  assert.deepEqual(checkOccupancyEvidence(incomplete, live), { state: 'miss', detail: 'judge-refused' });
  assert.deepEqual(checkOccupancyEvidence(record, live), { state: 'usable', facts: record.facts });
});

test('refuses ancestor-only evidence while preserving identity-change precedence', () => {
  const { input, record, live } = fixture();
  const chain = live.chain.slice(1);
  const facts = { ...input.facts, components: input.facts.components.slice(1) };
  const ancestorRecord = buildOccupancyEvidence({ ...input, chain, facts });
  assert.deepEqual(checkOccupancyEvidence(ancestorRecord, { ...live, chain }), {
    state: 'miss', detail: 'chain-root-mismatch',
  });
  assert.deepEqual(checkOccupancyEvidence(record, { ...live, chain }), { state: 'identity-changed' });
});

for (const [label, change, detail] of [
  ['different username', ({ live }) => { live.account = { ...live.account, username: 'Lin' }; }, 'account-mismatch'],
  ['different account home', ({ live }) => {
    live.account = { ...live.account, homedir: 'C:\\Users\\Other' };
  }, 'account-mismatch'],
  ['different probe script', ({ live }) => { live.scriptDigest = 'b'.repeat(64); }, 'script-digest-mismatch'],
  ['recorded platform differs', ({ record }) => ({ ...record, platform: 'linux' }), 'platform-mismatch'],
  ['Linux uses fresh inspection', ({ live, record }) => {
    live.platform = 'linux';
    return { ...record, platform: 'linux' };
  }, 'unsupported-platform'],
  ['invalid clock', ({ live }) => { live.nowMs = NaN; }, 'invalid-clock'],
  ['current judge refuses', ({ live }) => { live.judge = () => ({ ok: false }); }, 'judge-refused'],
  ['real judge refuses public write access', ({ input }) => {
    input.facts.components[0].sddl += '(A;;FA;;;WD)';
    return buildOccupancyEvidence(input);
  }, 'judge-refused'],
  ['facts contain only a claimed success', ({ record }) => ({ ...record, facts: { ok: true } }), 'judge-refused'],
  ['volume serial differs', ({ input }) => {
    input.facts.disk.volumeSerial = '415F1E64';
    return buildOccupancyEvidence(input);
  }, 'volume-serial-mismatch'],
  ['volume serial contains non-hex characters', ({ input }) => {
    input.facts.disk.volumeSerial = '415F1E63z';
    return buildOccupancyEvidence(input);
  }, 'volume-serial-mismatch'],
]) {
  test('requests renewal for ' + label, () => {
    const data = fixture();
    const record = change(data) ?? data.record;
    assert.deepEqual(checkOccupancyEvidence(record, data.live), { state: 'miss', detail });
  });
}

for (const [age, detail] of [[-1, 'issued-in-future'], [0, null], [DAY_MS, null], [DAY_MS + 1, 'expired']]) {
  test('checks the age boundary after ' + age + ' ms of elapsed time without a clock change', () => {
    const { record, live } = fixture();
    const result = checkOccupancyEvidence(record, { ...live, nowMs: record.issuedAtMs + age });
    assert.deepEqual(result, detail ? { state: 'miss', detail } : { state: 'usable', facts: record.facts });
  });
}

for (const rollbackSeconds of [20, 30, 31]) {
  test(`D54 checks evidence after 24 hours and ${rollbackSeconds} seconds of elapsed time with a ${rollbackSeconds}-second rollback`, () => {
    const { record, live } = fixture();
    const rollbackMs = rollbackSeconds * 1_000;
    const elapsedMs = DAY_MS + rollbackMs;
    const result = checkOccupancyEvidence(record, {
      ...live,
      nowMs: record.issuedAtMs + elapsedMs - rollbackMs,
      bootTimeMs: record.bootTimeMs - rollbackMs,
    });
    assert.deepEqual(result, rollbackSeconds === 31
      ? { state: 'miss', detail: 'boot-time-mismatch' }
      : { state: 'usable', facts: record.facts });
  });
}

for (const direction of [-1, 1]) {
  for (const drift of [BOOT_TOLERANCE_MS, BOOT_TOLERANCE_MS + 1]) {
    const offset = direction * drift;
    test('checks the boot-time boundary at ' + offset + ' ms', () => {
      const { record, live } = fixture();
      const result = checkOccupancyEvidence(record, { ...live, bootTimeMs: record.bootTimeMs + offset });
      assert.deepEqual(result, drift === BOOT_TOLERANCE_MS
        ? { state: 'usable', facts: record.facts }
        : { state: 'miss', detail: 'boot-time-mismatch' });
    });
  }
}

for (const [label, index, expired] of [['leaf', 0, false], ['ancestor', 2, false], ['expired leaf', 0, true]]) {
  test('requires account repair for a changed ' + label, () => {
    const { record, live } = fixture();
    live.chain = live.chain.map((item, position) => position === index ? { ...item, ino: '99' } : item);
    if (expired) live.nowMs = record.issuedAtMs + DAY_MS + 1;
    assert.deepEqual(checkOccupancyEvidence(record, live), { state: 'identity-changed' });
  });
}

test('requires account repair for a different root with the same chain', () => {
  const { record, live } = fixture();
  assert.deepEqual(checkOccupancyEvidence(record, { ...live, root: live.root + '-restored' }), {
    state: 'identity-changed',
  });
});

test('uses the Windows chain comparison and preserves the order of ancestors', () => {
  const { record, live } = fixture();
  const chain = live.chain.map((item) => ({ ...item, path: item.path.toUpperCase() }));
  assert.deepEqual(checkOccupancyEvidence(record, { ...live, chain }), { state: 'usable', facts: record.facts });
  assert.deepEqual(checkOccupancyEvidence(record, { ...live, root: live.root.toUpperCase() }), {
    state: 'usable', facts: record.facts,
  });
  assert.deepEqual(checkOccupancyEvidence(record, { ...live, chain: chain.reverse() }), { state: 'identity-changed' });
});

test('rejects missing and malformed evidence without attempting to judge it', (t) => {
  const { record, live } = fixture();
  const judge = t.mock.fn();
  for (const missing of [undefined, null]) {
    assert.deepEqual(checkOccupancyEvidence(missing, { ...live, judge }), { state: 'miss', detail: 'missing-evidence' });
  }
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const malformed = [
    { ok: true }, 'garbage', 42, true, Symbol('garbage'), [], proxy,
    { ...record, extra: true }, { ...record, account: { ...record.account, extra: true } },
    { ...record, chain: [{ ...record.chain[0], extra: true }, ...record.chain.slice(1)] },
    { ...record, account: { username: live.account.username } },
    { ...record, chain: [{ path: live.root, dev: record.chain[0].dev }, ...record.chain.slice(1)] },
    { ...record, chain: [] }, { ...record, chain: new Array(record.chain.length) },
    { ...record, bootTimeMs: '123' }, { ...record, issuedAtMs: Infinity }, { ...record, facts: [] },
    { ...record, format: 'other-format' }, { ...record, version: 2 }, { ...record, scriptDigest: 'a' },
  ];
  const incomplete = { ...record };
  delete incomplete.issuedAtMs;
  malformed.push(incomplete);
  for (const value of malformed) {
    assert.deepEqual(checkOccupancyEvidence(value, { ...live, judge }), { state: 'miss', detail: 'malformed-evidence' });
  }
  assert.equal(judge.mock.callCount(), 0);
});
