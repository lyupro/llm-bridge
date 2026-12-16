/** Guards OW-098 D34 byte-for-byte output and the D4 installed-home boundary. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runsShow } from '../../cli/runs-show.mjs';
import {
  buildRunRegistrationV1, RUN_REGISTRATION_FILE, runRegistrationBytes,
} from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { parseSettlementBytes, SETTLEMENT_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { ENV_KEYS } from '../../src/home/lib/package-identity.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { closeRunSettlement } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { withTempTree } from '../temp-tree.mjs';

const BIN = fileURLToPath(new URL('../../bin/llm-bridge.mjs', import.meta.url));
const REAL_HOME = fileURLToPath(new URL('../../src/home', import.meta.url));
const PROJECT = 'sample-project';
const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const ARGS = [PROJECT, RUN_ID, '--json'];
const PREFIX = `llm-bridge runs show: project "${PROJECT}", runId "${RUN_ID}"`;

function withStore(work) {
  return withTempTree('runs-show-', async (root) => {
    const homeRoot = path.join(root, 'home');
    const runsRootPath = path.join(root, 'records');
    const projectDir = path.join(runsRootPath, PROJECT);
    await fs.mkdir(homeRoot);
    await fs.mkdir(projectDir, { recursive: true });
    return work({ homeRoot, runsRootPath, projectDir });
  });
}

async function writeLookup(homeRoot, source) {
  const dir = path.join(homeRoot, 'lib', 'runner');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'run-settlement-lookup.mjs'), source, 'utf8');
}

async function captureShow(args, options) {
  const stdout = [];
  const stderr = [];
  const io = { stdout: { write: (chunk) => stdout.push(chunk) }, error: (line) => stderr.push(line) };
  const exitCode = await runsShow(args, io, options);
  return { exitCode, stdout, stderr };
}

test('writes the home Buffer unchanged with no extra bytes or stderr', () => withStore(async (options) => {
  const bytes = Buffer.from(' {\r\n  "text": "café"\r\n}', 'utf8');
  await writeLookup(options.homeRoot, `
    import assert from 'node:assert/strict';
    export const RUN_SETTLEMENT_LOOKUP_PROTOCOL = 1;
    export function findRunSettlement(projectDir, runId) {
      assert.equal(projectDir, ${JSON.stringify(options.projectDir)});
      assert.equal(runId, ${JSON.stringify(RUN_ID)});
      return { outcome: 'found', bytes: Buffer.from(${JSON.stringify([...bytes])}) };
    }
  `);

  assert.deepEqual(await captureShow(ARGS, options), { exitCode: 0, stdout: [bytes], stderr: [] });
}));

for (const outcome of ['not_found', 'ambiguous', 'not_sealed', 'invalid']) {
  test(`reports ${outcome} on one stderr line and leaves stdout empty`, () => withStore(async (options) => {
    const dir = path.join(options.projectDir, 'attempt-a');
    const otherDir = path.join(options.projectDir, 'attempt-b');
    const [result, line] = {
      not_found: [{ outcome }, `${PREFIX} was not found`],
      ambiguous: [
        { outcome, dirs: [dir, otherDir] }, `${PREFIX} is ambiguous. Matching folders: ${dir}, ${otherDir}`,
      ],
      not_sealed: [{ outcome, dir }, `${PREFIX} is not yet sealed`],
      invalid: [{ outcome, dir, message: 'Bad JSON\r\nat offset 1' }, `${PREFIX} has an invalid record: Bad JSON at offset 1`],
    }[outcome];
    await writeLookup(options.homeRoot, `
      export const RUN_SETTLEMENT_LOOKUP_PROTOCOL = 1;
      export const findRunSettlement = () => (${JSON.stringify(result)});
    `);

    assert.deepEqual(await captureShow(ARGS, options), { exitCode: 1, stdout: [], stderr: [line] });
  }));
}

test('rejects an unknown project before calling the lookup', () => withStore(async (options) => {
  await writeLookup(options.homeRoot, `
    export const RUN_SETTLEMENT_LOOKUP_PROTOCOL = 1;
    export function findRunSettlement() { throw new Error('lookup called for unknown project'); }
  `);

  assert.deepEqual(await captureShow(['missing', RUN_ID, '--json'], options), {
    exitCode: 1, stdout: [], stderr: ['llm-bridge runs show: unknown project "missing"'],
  });
}));

for (const [label, source, reason] of [
  ['missing', null, /Cannot find module/],
  ['protocol 2', 'export const RUN_SETTLEMENT_LOOKUP_PROTOCOL = 2; export function findRunSettlement() {}',
    /RUN_SETTLEMENT_LOOKUP_PROTOCOL must be 1/],
  ['missing function', 'export const RUN_SETTLEMENT_LOOKUP_PROTOCOL = 1;', /findRunSettlement is not a function/],
]) {
  test(`requires a home update when the lookup module is ${label}`, () => withStore(async (options) => {
    if (source !== null) await writeLookup(options.homeRoot, source);

    const { exitCode, stdout, stderr } = await captureShow(ARGS, options);
    assert.equal(exitCode, 1);
    assert.deepEqual(stdout, []);
    assert.equal(stderr.length, 1);
    assert.match(stderr[0], reason);
    assert.match(stderr[0], /^llm-bridge runs show: cannot load [^\r\n]+\. Run llm-bridge update\.$/);
  }));
}

test('the public command streams a real version 2 settlement from the installed-home lookup', () => withStore(async (options) => {
  const dir = path.join(options.projectDir, '2026-12-10_214000.rid1_run');
  await fs.mkdir(dir);
  publishRunId(dir, RUN_ID);
  const registration = buildRunRegistrationV1({
    version: 1,
    runId: RUN_ID,
    settlementGeneration: 1,
    orderId: 'OW-098',
    phase: '7.6b',
    agent: 'codex',
    registeredAt: '2026-12-10T21:40:00.000Z',
    requestedModel: 'test-model',
    requestedModelSource: 'family',
    repositoryIdentity: { version: 1, gitCommonDir: '/repo/.git', rootCommits: [], reason: null },
  });
  await fs.writeFile(path.join(dir, RUN_REGISTRATION_FILE), runRegistrationBytes(registration));
  await fs.writeFile(path.join(dir, 'status.json'),
    JSON.stringify({ status: 'OK', [SETTLEMENT_GENERATION_STATUS_KEY]: 1 }), 'utf8');
  await fs.writeFile(path.join(dir, 'meta.json'), '{"status":"OK"}', 'utf8');
  assert.equal(closeRunSettlement(dir, {
    finishedAt: '2026-12-10T21:41:00.000Z',
    endCause: 'completed',
    recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
  }).outcome, 'settled');
  const bytes = await fs.readFile(path.join(dir, SETTLEMENT_FILE));
  assert.equal(parseSettlementBytes(bytes).version, 2);

  const result = spawnSync(process.execPath, isolatedNodeArgs(makeAccountProfile(), [BIN, 'runs', 'show', ...ARGS]), {
    env: { ...process.env, [ENV_KEYS.home]: REAL_HOME, [ENV_KEYS.runsRoot]: options.runsRootPath },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString('utf8'));
  assert.deepEqual(result.stdout, bytes);
  assert.equal(result.stderr.length, 0);
}));
