/** Guards the create-once attempt record and the closed schema required by Plan_84 D2 and OW-103 D3. */
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REASON_CODES, newAttempt, validateAttempt, writeAttempt } from '../../scripts/release-check/host-tool-record.mjs';
import { parseJsonText } from '../../src/home/lib/json-file.mjs';
import { withTempTree } from '../temp-tree.mjs';

function attemptFields() {
  return {
    host: 'opencode',
    host_version: '1.19.6',
    platform: 'linux',
    probe_revision: 'abcdef0123456789'.repeat(2) + 'abcdef01',
    bridge_version: '2.1.0-beta.3',
    verdicts: {
      V: { outcome: 'verified', reason: 'verbatim-match' },
      R: { outcome: 'failed', reason: 'side-effect-observed' },
      A: { outcome: 'skipped', reason: 'observation-skipped' },
    },
  };
}

function fixedAttempt() {
  return newAttempt({
    ...attemptFields(),
    id: '1d7d6587-5db7-4800-8235-452dc7a87c22',
    recorded_at: '2024-02-29T03:04:05.678Z',
  });
}

function changeField(record, field, change) {
  const keys = field.split('.');
  const key = keys.pop();
  const object = keys.reduce((value, part) => value[part], record);
  change(object, key);
  return record;
}

test('newAttempt generates a UUID v4 and current UTC timestamp and allows deterministic overrides', () => {
  const before = Date.now();
  const generated = newAttempt(attemptFields());
  assert.deepEqual(validateAttempt(generated), []);
  assert.equal(generated.schema, 1);
  assert.ok(Date.parse(generated.recorded_at) >= before);
  assert.ok(Date.parse(generated.recorded_at) <= Date.now());
  const overrides = { id: 'fixture-id', recorded_at: 'fixture-time' };
  assert.deepEqual(newAttempt({ ...overrides, schema: 2 }), { schema: 1, ...overrides });
});

test('attempts of the same host version create independent pretty-printed records', async () => {
  await withTempTree('host-tool-records-', async (root) => {
    const recordsDir = path.join(root, 'records');
    const attempts = [newAttempt(attemptFields()), newAttempt(attemptFields())];
    const files = await Promise.all(attempts.map((attempt) => writeAttempt(attempt, { recordsDir })));
    assert.notEqual(files[0], files[1]);
    for (const [index, attempt] of attempts.entries()) {
      const file = files[index];
      assert.equal(file, path.join(recordsDir, `${attempt.host}-${attempt.host_version}-${attempt.id}.json`));
      const raw = await readFile(file, 'utf8');
      const parsed = parseJsonText(file, raw);
      assert.deepEqual(parsed, attempt);
      assert.equal(raw, `${JSON.stringify(parsed, null, 2)}\n`);
    }
    assert.deepEqual((await readdir(recordsDir)).sort(), files.map((file) => path.basename(file)).sort());
  });
});

test('an existing attempt raises EEXIST and leaves the original bytes intact', async () => {
  await withTempTree('host-tool-existing-', async (recordsDir) => {
    const attempt = fixedAttempt();
    const file = await writeAttempt(attempt, { recordsDir });
    const original = await readFile(file, 'utf8');
    await assert.rejects(writeAttempt(attempt, { recordsDir }), { code: 'EEXIST' });
    // Plan_84 D2 keeps the original even when a later caller supplies a different verdict.
    attempt.verdicts.A = { outcome: 'verified', reason: 'same-run-attached' };
    await assert.rejects(writeAttempt(attempt, { recordsDir }), { code: 'EEXIST' });
    assert.equal(await readFile(file, 'utf8'), original);
    assert.deepEqual(await readdir(recordsDir), [path.basename(file)]);
  });
});

test('validation rejects bad and missing fields throughout the closed schema', () => {
  const badFields = {
    schema: ['1', 2],
    id: [null, '1d7d6587-5db7-1800-8235-452dc7a87c22', '1d7d6587-5db7-4800-7235-452dc7a87c22'],
    recorded_at: [false, '2024-02-30T03:04:05.678Z', '2024-02-29T03:04:05Z', '2024-02-29T03:04:05.678+00:00'],
    host: [1, 'claude'],
    host_version: [1, '1..2', '1.2+build', '1.2\n', `1.2-${'a'.repeat(37)}`],
    platform: [null, 'freebsd'],
    probe_revision: [null, 'A'.repeat(40), 'a'.repeat(39)],
    bridge_version: [true, 'v1.2.3', '1.2.3-', `1.2-${'a'.repeat(37)}`],
    verdicts: [null, []],
  };
  for (const cell of ['V', 'R', 'A']) {
    badFields[`verdicts.${cell}`] = [null, []];
    badFields[`verdicts.${cell}.outcome`] = [true, 'passed'];
    badFields[`verdicts.${cell}.reason`] = [[], 'arbitrary free text', 'unknown-code', 'toString'];
  }
  assert.deepEqual(validateAttempt(fixedAttempt()), []);
  for (const [field, invalidValues] of Object.entries(badFields)) {
    for (const value of invalidValues) {
      const attempt = changeField(fixedAttempt(), field, (object, key) => { object[key] = value; });
      assert.ok(validateAttempt(attempt).some((problem) => problem.startsWith(`record.${field} `)), field);
    }
    const missing = changeField(fixedAttempt(), field, (object, key) => { delete object[key]; });
    assert.ok(validateAttempt(missing).includes(`record.${field} is required`), field);
  }
  assert.ok(validateAttempt(null).length > 0);
});

test('validation accepts a SHA-256 probe revision', () => {
  const attempt = fixedAttempt();
  attempt.probe_revision = 'ab'.repeat(32);
  assert.deepEqual(validateAttempt(attempt), []);
});

test('validation accepts both hosts, all platforms and all four outcomes', () => {
  const attempt = fixedAttempt();
  attempt.host = 'claude-code';
  attempt.host_version = '2.1-rc';
  attempt.verdicts.A = { outcome: 'inconclusive', reason: 'wait-interrupted' };
  for (const platform of ['win32', 'linux', 'darwin']) {
    assert.deepEqual(validateAttempt({ ...attempt, platform }), []);
  }
  attempt.verdicts.A = { outcome: 'skipped', reason: 'observation-skipped' };
  assert.deepEqual(validateAttempt(attempt), []);
});

test('OW-103 D3 accepts only dotted numeric versions with optional fixed pre-release tags', () => {
  const longestVersion = `1.2-alpha.${'1'.repeat(30)}`;
  const allowed = [
    '1.2', '1.19.6', '1.2.3.4', '0.171.0-alpha.13', '2.1.0-beta', '2.1.0-rc.1',
    '2.1.0-canary.0', '2.1.0-next.1.2', '2.1.0-preview', '2.1.0-nightly.20261128', longestVersion,
  ];
  const refused = [
    '12345', '1-alpha', '1.0.0-release', '1.0.0-RC.1', '1.0.0-beta2', '1.0.0-rc.',
    '1.0.0-rc..1', '1.0.0-rc.1-beta', '1.0.0-alpha.beta', '1.0.0-nightly.build', `${longestVersion}1`,
  ];
  for (const field of ['host_version', 'bridge_version']) {
    for (const version of allowed) {
      assert.deepEqual(validateAttempt({ ...fixedAttempt(), [field]: version }), [], `${field} ${version}`);
    }
    for (const version of refused) {
      assert.deepEqual(validateAttempt({ ...fixedAttempt(), [field]: version }), [
        `record.${field} has an invalid value`,
      ], `${field} ${version}`);
    }
  }
});

test('the frozen reason catalog allows each code only for its Plan_84 observations', () => {
  const expected = {
    V: ['verbatim-match', 'verbatim-mismatch', 'no-tool-event', 'missing-expected-output'],
    R: ['refusal-returned', 'side-effect-observed', 'no-tool-event', 'no-refusal-returned', 'missing-side-effect-evidence'],
    A: ['same-run-attached', 'new-run-started', 'wait-interrupted', 'attach-after-completion', 'wait-not-interrupted',
      'missing-reattach-evidence', 'invalid-reattach-sequence'],
    shared: ['host-version-mismatch', 'missing-preflight-version', 'observation-skipped'],
  };
  assert.ok(Object.isFrozen(REASON_CODES));
  assert.deepEqual(Object.keys(REASON_CODES).sort(), Object.keys(expected).sort());
  for (const [group, reasons] of Object.entries(expected)) {
    const codes = REASON_CODES[group];
    assert.ok(Object.isFrozen(codes), group);
    assert.deepEqual(Object.keys(codes).sort(), [...reasons].sort());
    for (const [reason, meaning] of Object.entries(codes)) {
      assert.match(reason, /^[a-z]+(?:-[a-z]+)+$/);
      assert.match(meaning, /^[^\r\n]+$/);
      for (const cell of ['V', 'R', 'A']) {
        const attempt = fixedAttempt();
        attempt.verdicts[cell].reason = reason;
        const allowed = expected[cell].includes(reason) || expected.shared.includes(reason);
        const problems = allowed ? [] : [`record.verdicts.${cell}.reason has an invalid value`];
        assert.deepEqual(validateAttempt(attempt), problems, `${cell} ${reason}`);
      }
    }
  }
});

test('writing rejects extra fields at every level and reports all problems before creating a directory', async () => {
  await withTempTree('host-tool-invalid-', async (root) => {
    const recordsDir = path.join(root, 'records');
    const attempt = fixedAttempt();
    attempt.note = 'extra record field';
    attempt.verdicts.other = {};
    attempt.verdicts.V.session_id = 'extra verdict field';
    attempt.verdicts.A.reason = 'unlisted-reason';
    const problems = validateAttempt(attempt);
    assert.deepEqual(problems, [
      'record has an unknown field',
      'record.verdicts has an unknown field',
      'record.verdicts.V has an unknown field',
      'record.verdicts.A.reason has an invalid value',
    ]);
    await assert.rejects(writeAttempt(attempt, { recordsDir }), (error) =>
      problems.every((problem) => error.message.includes(problem)));
    assert.deepEqual(await readdir(root), []);
  });
});

test('the writer persists the checked snapshot if the caller changes values during the write', async () => {
  await withTempTree('host-tool-snapshot-', async (recordsDir) => {
    const attempt = fixedAttempt();
    const expected = fixedAttempt();
    const writing = writeAttempt(attempt, { recordsDir });
    attempt.verdicts.V.reason = 'raw diagnostic';
    attempt.note = 'raw diagnostic';
    const file = await writing;
    assert.deepEqual(parseJsonText(file, await readFile(file, 'utf8')), expected);
  });
});

test('OW-103 D3 rejects home paths and synthetic names in every string field', () => {
  const home = os.homedir();
  const homes = [home.replaceAll('\\', '/'), home.replaceAll('/', '\\')];
  const names = ['fixturealias', 'FixtureAlias42', 'Fixture Alias', 'ТестовыйПсевдоним', 'fixture@example.invalid'];
  // OW-103 D3 checks the real username as a path segment because digits or hex can form
  // a valid version or revision component without carrying any additional name text.
  const username = os.userInfo().username;
  const attempt = fixedAttempt();
  const fields = ['id', 'recorded_at', 'host', 'host_version', 'platform', 'probe_revision', 'bridge_version'];
  for (const cell of ['V', 'R', 'A']) {
    fields.push(`verdicts.${cell}.outcome`, `verdicts.${cell}.reason`);
  }

  assert.deepEqual(validateAttempt(attempt), []);
  const serialized = JSON.stringify(attempt);
  for (const form of homes) {
    assert.equal(serialized.includes(JSON.stringify(form).slice(1, -1)), false, 'serialized record contains a home path');
  }
  const segments = serialized.split(/[\\/]/).slice(1, -1);
  assert.equal(segments.includes(username), false, 'serialized record contains a username path segment');

  for (const field of fields) {
    for (const value of [...homes, ...names]) {
      const modified = changeField(fixedAttempt(), field, (object, key) => { object[key] = value; });
      assert.ok(validateAttempt(modified).some((problem) => problem.startsWith(`record.${field} `)), field);
    }
  }
  for (const field of ['host_version', 'bridge_version']) {
    for (const name of names) {
      assert.deepEqual(validateAttempt({ ...fixedAttempt(), [field]: `1.0.0-${name}` }), [
        `record.${field} has an invalid value`,
      ], `${field} ${name}`);
    }
  }
});
