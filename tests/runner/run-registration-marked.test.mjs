/** Guards OW-098 7.4j marked registration prefixes. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { readRecordFact } from '../../src/home/lib/meta/record-fact.mjs';
import { ATTEMPT_OWNER_FILE, readAttemptOwner } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { readAttemptMarker, SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { parseRunRegistrationBytes, RUN_REGISTRATION_FILE } from '../../src/home/lib/meta/run-registration-record.mjs';
import { settlementCleanupProtection } from '../../src/home/lib/meta/settlement-protection.mjs';
import { attemptGateAddress, tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { git } from '../../src/home/lib/runner/git-state.mjs';
import { REPOSITORY_IDENTITY_FILE } from '../../src/home/lib/runner/repository-identity.mjs';
import { makeRunDir, runDirPath } from '../../src/home/lib/runner/run-dir.mjs';
import { isRunId, markRunDirPath, newRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { registerAttempt, registerMarkedRunAttempt, registerRunAttempt } from '../../src/home/lib/runner/run-registration.mjs';
import { settlementCapability } from '../../src/home/lib/runner/settlement-capability.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const STATUS_FILE = 'status.json';
const REGISTERED_AT = '2026-12-07T17:00:00.000Z';
const UNMARKED_FILES = [STATUS_FILE, RUN_ID_FILE, REPOSITORY_IDENTITY_FILE];

function fixture(t) {
  const root = makeTempTree('run-registration-marked-');
  t.after(() => removeTempTree(root));
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(repoRoot);
  const runDir = makeRunDir(markRunDirPath(runDirPath(root, 'fixture')));
  return {
    runDir,
    repoRoot,
    status: { state: 'running', repo: repoRoot, agent: 'codex-build' },
    registration: {
      orderId: 'fixture', phase: null, agent: 'codex-build', requestedModel: 'fixture-model', requestedModelSource: 'config',
    },
    owner: { pid: process.pid, processStartedAt: Date.now() - process.uptime() * 1_000 },
    platform: process.platform,
    now: () => new Date(REGISTERED_AT),
  };
}

function gateSupported(t, { runDir, platform }) {
  if (attemptGateAddress(runDir, newRunId(), platform) !== null) return true;
  t.skip(`The attempt gate has no address on ${platform}`);
  return false;
}

function assertFiles(runDir, expected) {
  assert.deepEqual(fs.readdirSync(runDir).sort(), [...expected].sort());
}

function startupStatus(runDir) {
  return readJsonFileSync(path.join(runDir, STATUS_FILE));
}

function registrationRecord(runDir) {
  return parseRunRegistrationBytes(fs.readFileSync(path.join(runDir, RUN_REGISTRATION_FILE)));
}

function assertId(runDir, runId) {
  assert.ok(isRunId(runId));
  assert.deepEqual(readJsonFileSync(path.join(runDir, RUN_ID_FILE)), { version: 1, runId });
}

function assertOwner(input, runId) {
  const fact = readAttemptOwner(input.runDir);
  assert.equal(fact.kind, 'present');
  assert.deepEqual(fact.value, {
    version: 1, runId, generation: 1, owner: { ...input.owner, role: 'launcher' }, handoff: null, updatedAt: REGISTERED_AT,
  });
}

async function assertGateState({ runDir, platform }, runId, held) {
  const gate = await tryAttemptGate({ runDir, runId, platform, role: 'closer' });
  try {
    assert.equal(gate.gated, !held);
    if (held) assert.equal(gate.busy, true);
  } finally {
    if (gate.gated) await gate.release();
  }
}

function fixtureGit(repoRoot, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  env.GIT_CONFIG_GLOBAL = path.join(path.dirname(repoRoot), 'absent-git-config');
  env.GIT_CONFIG_NOSYSTEM = '1';
  const result = git(repoRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'commit.gpgsign=false', ...args], env);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
}

test('reads the installed D25 switch afresh and propagates invalid config', () => {
  const home = makeTempTree('settlement-marking-config-');
  const moduleUrl = new URL('../../src/home/lib/runner/run-registration.mjs', import.meta.url);
  // The installed home is resolved at import time, so use one isolated process for every edit.
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { readSettlementMarking } from ${JSON.stringify(moduleUrl.href)};

    const configFile = path.join(process.env.LLM_BRIDGE_HOME, 'config.json');
    const write = (config) => fs.writeFileSync(configFile, JSON.stringify(config), 'utf8');
    write({});
    assert.equal(readSettlementMarking(), false);
    write({ settlementMarking: true });
    assert.equal(readSettlementMarking(), true);
    write({ settlementMarking: false });
    assert.equal(readSettlementMarking(), false);
    write({ settlementMarking: 'true' });
    assert.throws(() => readSettlementMarking(), /settlementMarking.*must be true or false/);
  `], { encoding: 'utf8', env: { ...process.env, LLM_BRIDGE_HOME: home } });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});

test('publishes the marked startup records under the attempt gate in D19 order', async (t) => {
  const input = fixture(t);
  const { runDir, repoRoot } = input;
  if (!gateSupported(t, input)) return;

  const steps = [];
  const result = await registerMarkedRunAttempt(input, {
    async afterStep(step) {
      steps.push(step);
      if (step === 'status') fixtureGit(repoRoot, 'init', '--quiet');
      // D17 must freeze identity before a new root commit becomes visible to Git.
      if (step === 'registration') {
        await assertGateState(input, registrationRecord(runDir).runId, false);
        fixtureGit(repoRoot, 'commit', '--quiet', '--allow-empty', '-m', 'after identity capture');
      }
      if (step === 'owner' || step === 'id') await assertGateState(input, registrationRecord(runDir).runId, true);
    },
  });

  assert.deepEqual(steps, ['status', 'registration', 'owner', 'id']);
  const { runId } = result;
  assert.deepEqual(result, { runId, marked: true });
  assert.ok(Object.isFrozen(result));
  assertFiles(runDir, [...UNMARKED_FILES, RUN_REGISTRATION_FILE, ATTEMPT_OWNER_FILE]);
  assert.deepEqual(startupStatus(runDir), {
    ...input.status, repository_identity_expected: true, [SETTLEMENT_GENERATION_STATUS_KEY]: 1,
  });
  assertId(runDir, runId);
  const repositoryIdentity = {
    version: 1, gitCommonDir: fs.realpathSync(path.join(repoRoot, '.git')), rootCommits: [], reason: null,
  };
  assert.deepEqual(registrationRecord(runDir), {
    ...input.registration, version: 1, runId, settlementGeneration: 1, registeredAt: REGISTERED_AT, repositoryIdentity,
  });
  assert.deepEqual(readJsonFileSync(path.join(runDir, REPOSITORY_IDENTITY_FILE)), repositoryIdentity);
  assertOwner(input, runId);
  const statusFact = readRecordFact(path.join(runDir, STATUS_FILE));
  assert.equal(readAttemptMarker({ runDir, statusFact }).marker, 'marked');
  assert.deepEqual(settlementCleanupProtection(runDir), { protected: true, reason: 'unreceipted' });
  await assertGateState(input, runId, false);
});

const PUBLISHED_FILES = [STATUS_FILE, RUN_REGISTRATION_FILE, ATTEMPT_OWNER_FILE, RUN_ID_FILE];
for (const [index, step] of ['status', 'registration', 'owner', 'id'].entries()) {
  test(`preserves the protected prefix on failure after ${step}`, async (t) => {
    const input = fixture(t);
    const { runDir } = input;
    if (!gateSupported(t, input)) return;

    const failure = new Error(`failure after ${step}`);
    await assert.rejects(registerMarkedRunAttempt(input, {
      afterStep(current) {
        if (current === step) throw failure;
      },
    }), (error) => error === failure);

    assertFiles(runDir, PUBLISHED_FILES.slice(0, index + 1));
    assert.equal(startupStatus(runDir)[SETTLEMENT_GENERATION_STATUS_KEY], 1);
    assert.deepEqual(settlementCleanupProtection(runDir), {
      protected: true, reason: step === 'id' ? 'unreceipted' : 'marker-integrity',
    });
    if (index >= 1) {
      const { runId } = registrationRecord(runDir);
      if (index >= 2) assertOwner(input, runId);
      if (step === 'id') assertId(runDir, runId);
      await assertGateState(input, runId, false);
    }
  });
}

test('preserves an existing immutable registration on a publication conflict', async (t) => {
  const input = fixture(t);
  const { runDir } = input;
  if (!gateSupported(t, input)) return;

  const file = path.join(runDir, RUN_REGISTRATION_FILE);
  const original = 'pre-existing registration bytes\n';
  await assert.rejects(registerMarkedRunAttempt(input, {
    afterStep(step) {
      if (step === 'status') fs.writeFileSync(file, original, { encoding: 'utf8', flag: 'wx' });
    },
  }), { code: 'EPUBLISHCONFLICT' });
  assertFiles(runDir, [STATUS_FILE, RUN_REGISTRATION_FILE]);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('rejects invalid registration metadata before publishing the registration record', async (t) => {
  const input = fixture(t);
  const { runDir } = input;
  if (!gateSupported(t, input)) return;

  await assert.rejects(registerMarkedRunAttempt({
    ...input, registration: { ...input.registration, requestedModelSource: 'codex default' },
  }), /requestedModel/);
  assertFiles(runDir, [STATUS_FILE]);
  assert.deepEqual(settlementCleanupProtection(runDir), { protected: true, reason: 'marker-integrity' });
});

function assertUnmarked(input, runId) {
  assertId(input.runDir, runId);
  assertFiles(input.runDir, UNMARKED_FILES);
  assert.deepEqual(startupStatus(input.runDir), { ...input.status, repository_identity_expected: true });
}

test('keeps the D25 marking-off registrar unchanged', (t) => {
  const input = fixture(t);
  const result = registerRunAttempt(input);
  assertUnmarked(input, result.runId);
  assert.deepEqual(result, { runId: result.runId });
  assert.ok(Object.isFrozen(result));
});

test('D25 marking off dispatches to the legacy registrar with the same startup bytes', async (t) => {
  const input = fixture(t);
  const legacyDir = path.join(path.dirname(input.runDir), 'legacy');
  fs.mkdirSync(legacyDir);
  const legacy = registerRunAttempt({ ...input, runDir: legacyDir });
  const result = await registerAttempt({
    ...input, marking: false,
    link: () => assert.fail('marking off must bypass the link probe'),
    afterStep: () => assert.fail('marking off must bypass marked publication'),
  });

  assert.deepEqual(result, { runId: result.runId });
  assertUnmarked(input, result.runId);
  for (const file of [STATUS_FILE, REPOSITORY_IDENTITY_FILE]) {
    assert.deepEqual(fs.readFileSync(path.join(input.runDir, file)), fs.readFileSync(path.join(legacyDir, file)));
  }
  const legacyIdBytes = fs.readFileSync(path.join(legacyDir, RUN_ID_FILE), 'utf8');
  assert.equal(fs.readFileSync(path.join(input.runDir, RUN_ID_FILE), 'utf8'),
    legacyIdBytes.replace(legacy.runId, result.runId));
});

test('D25 marking on dispatches with the marked registrar inputs and seams', async (t) => {
  const input = fixture(t);
  const steps = [];
  const result = await registerAttempt({
    ...input, marking: true, afterStep: (step) => steps.push(step),
  });

  // D23 allows the marked registrar to fall back on platforms with no attempt gate.
  if (attemptGateAddress(input.runDir, result.runId, input.platform) === null) {
    assert.deepEqual(result, { runId: result.runId, marked: false, reason: 'unsupported-platform' });
    assertUnmarked(input, result.runId);
    assert.deepEqual(steps, []);
    return;
  }

  assert.deepEqual(result, { runId: result.runId, marked: true });
  assert.deepEqual(steps, ['status', 'registration', 'owner', 'id']);
  assert.equal(startupStatus(input.runDir)[SETTLEMENT_GENERATION_STATUS_KEY], 1);
  assert.deepEqual(registrationRecord(input.runDir), {
    ...input.registration, version: 1, runId: result.runId, settlementGeneration: 1, registeredAt: REGISTERED_AT,
    repositoryIdentity: readJsonFileSync(path.join(input.runDir, REPOSITORY_IDENTITY_FILE)),
  });
  assertOwner(input, result.runId);
});

for (const platform of ['freebsd', 'darwin']) {
  test(`registers unmarked on ${platform} without probing`, async (t) => {
    const input = { ...fixture(t), platform };
    const result = await registerMarkedRunAttempt(input, {
      link: () => assert.fail('the link probe ran on an unsupported platform'),
    });
    assert.deepEqual(result, { runId: result.runId, marked: false, reason: 'unsupported-platform' });
    assert.ok(Object.isFrozen(result));
    assertUnmarked(input, result.runId);
  });
}

function assertProbeFiles(source, target, runDir) {
  for (const file of [source, target]) {
    assert.equal(path.dirname(file), runDir);
    assert.match(path.basename(file), /^\.settlement-probe-/);
  }
  assert.notEqual(source, target);
  assert.ok(fs.statSync(source).isFile());
  assert.equal(fs.existsSync(target), false);
  assertFiles(runDir, [path.basename(source)]);
}

test('probes no-replace hard links inside the reserved folder and removes both probe names', (t) => {
  const { runDir } = fixture(t);
  let linkCount = 0;
  const result = settlementCapability({ runDir, platform: 'linux' }, {
    link(source, target) {
      linkCount += 1;
      assertProbeFiles(source, target, runDir);
      fs.linkSync(source, target);
      assert.equal(fs.statSync(source).ino, fs.statSync(target).ino);
    },
  });
  assert.equal(linkCount, 1);
  assert.deepEqual(result, { supported: true, reason: null });
  assert.ok(Object.isFrozen(result));
  assertFiles(runDir, []);
});

for (const code of ['EPERM', 'ENOTSUP', 'EXDEV', 'EOPNOTSUPP']) {
  test(`registers unmarked after ${code} from the link probe and removes the probe source`, async (t) => {
    const input = { ...fixture(t), platform: 'linux' };
    const result = await registerMarkedRunAttempt(input, {
      link(source, target) {
        assertProbeFiles(source, target, input.runDir);
        throw Object.assign(new Error('unsupported hard link'), { code });
      },
    });
    assert.deepEqual(result, { runId: result.runId, marked: false, reason: code });
    assertUnmarked(input, result.runId);
  });
}

test('propagates unexpected probe errors before publishing any record', async (t) => {
  const input = { ...fixture(t), platform: 'linux' };
  const failure = Object.assign(new Error('probe I/O failure'), { code: 'EIO' });
  await assert.rejects(registerMarkedRunAttempt(input, {
    link(source, target) {
      assertProbeFiles(source, target, input.runDir);
      throw failure;
    },
  }), (error) => error === failure);
  assertFiles(input.runDir, []);
});
