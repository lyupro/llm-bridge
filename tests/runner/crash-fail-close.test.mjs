/** Guards OW-098 7.4f3 close recording before the crash handler answers with a fresh FAIL. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { test } from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import {
  SETTLEMENT_CLOSE_FILE, parseSettlementCloseBytes, settlementCloseBytes,
} from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { exitCodeFor, noRecountLine } from '../../src/home/lib/write-meta.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runnerUrl = new URL('../../src/home/lib/run-codex.mjs', import.meta.url).href;
const contextUrl = new URL('../../src/home/lib/runner/run-context.mjs', import.meta.url).href;
const handoffUrl = new URL('../../src/home/lib/runner/attempt-handoff.mjs', import.meta.url).href;
const agent = 'codex-build';
const runId = '12345678-9abc-4def-8abc-123456789abc';
const crashMessage = 'crash before a verdict';
const recoveryDecision = { disposition: 'not_applicable', childRunId: null, reason: null };
const read = (dir, name) => fs.readFileSync(path.join(dir, name));
const kernelTests = { skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false };

function withAttempt(marker, work) {
  return withTempTree('crash-fail-close-', (root) => {
    const dir = path.join(root, '2026-12-04_200500.rid1_crash-fail-close');
    fs.mkdirSync(dir);
    publishRunId(dir, runId);
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
      state: 'running', agent, ...(marker === 'absent' ? {} : { settlement_generation: 1 }),
    }), 'utf8');
    if (marker === 'marked') {
      fs.writeFileSync(path.join(dir, RUN_REGISTRATION_FILE), runRegistrationBytes({
        version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4f3',
        agent, registeredAt: '2026-12-04T20:05:00.000Z',
        requestedModel: 'test-model', requestedModelSource: 'family',
        repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
      }));
    }
    return work(dir);
  });
}

function crash(dir, { launcher = false, owned = true, checkOrder = false, saveCredential = false, closeBytes } = {}) {
  const code = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { installRunnerCrashBoundary } from ${JSON.stringify(runnerUrl)};
    import { ownAttempt, recordAttemptCredential, setRun, setWorkerDir } from ${JSON.stringify(contextUrl)};
    import { issueAttemptHandoff, acceptAttemptHandoff } from ${JSON.stringify(handoffUrl)};
    const dir = ${JSON.stringify(dir)};
    const repliesToFile = ${!launcher};
    installRunnerCrashBoundary(repliesToFile);
    if (repliesToFile) setWorkerDir(dir);
    setRun(dir, ${JSON.stringify(agent)});
    if (${owned}) ownAttempt(dir);
    if (${saveCredential}) {
      const attempt = { runDir: dir, runId: ${JSON.stringify(runId)} };
      const issued = await issueAttemptHandoff(attempt);
      assert.equal(issued.issued, true);
      const authority = repliesToFile ? await acceptAttemptHandoff({ ...attempt, token: issued.token }) : issued;
      if (repliesToFile) assert.equal(authority.accepted, true);
      recordAttemptCredential(dir, authority.credential);
      // OW-098 7.4g6b rejects admission once a close exists, so model the owner's close after admission.
      const close = ${JSON.stringify(closeBytes?.toString('base64'))};
      if (close !== undefined) {
        fs.writeFileSync(path.join(dir, ${JSON.stringify(SETTLEMENT_CLOSE_FILE)}), Buffer.from(close, 'base64'));
      }
    }
    if (${checkOrder}) {
      const assertCloseExists = () => assert.ok(fs.existsSync(path.join(dir, ${JSON.stringify(SETTLEMENT_CLOSE_FILE)})));
      if (repliesToFile) {
        const link = fs.linkSync;
        fs.linkSync = (source, target) => {
          if (target === path.join(dir, 'reply.txt')) assertCloseExists();
          return link(source, target);
        };
      } else {
        const print = console.log;
        console.log = (...args) => { assertCloseExists(); print(...args); };
      }
    }
    assert.ok(!fs.existsSync(path.join(dir, 'meta.json')));
    throw new Error(${JSON.stringify(crashMessage)});
  `;
  const child = spawnSync(process.execPath, isolatedNodeArgs(makeAccountProfile(), ['--input-type=module', '--eval', code]), {
    encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null, child.stderr);
  assert.equal(child.status, exitCodeFor('FAIL'), child.stderr);
  for (const file of [SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE]) {
    assert.equal(fs.existsSync(path.join(dir, file)), false, file);
  }
  return child;
}

function assertFreshFail(dir, child, launcher = false) {
  const meta = JSON.parse(read(dir, 'meta.json').toString('utf8'));
  const reason = `Codex runner crashed: ${crashMessage}`;
  assert.equal(meta.status, 'FAIL');
  assert.equal(meta.reason, reason);
  assert.equal(JSON.parse(read(dir, 'status.json').toString('utf8')).state, 'failed');
  const reply = [
    `FAIL — ${reason}`,
    orderDiagnosticMessage('next-action', { variant: 'fail-no-result' }),
    `Log: llm-bridge read ${dir}`,
    noRecountLine(dir),
    `Run: ${dir}`,
  ].join('\n');
  if (launcher) {
    assert.equal(child.stdout, `${reply}\n`);
    assert.equal(fs.existsSync(path.join(dir, 'reply.txt')), false);
  } else {
    assert.deepEqual(read(dir, 'reply.txt'), Buffer.from(`${reply}\n`, 'utf8'));
    assert.equal(child.stdout, '');
  }
  return meta;
}

for (const launcher of [false, true]) {
  test(`an owned marked ${launcher ? 'launcher' : 'worker'} crash records the close before answering`, kernelTests, () =>
    withAttempt('marked', (dir) => {
      const child = crash(dir, { launcher, checkOrder: true, saveCredential: true });
      const meta = assertFreshFail(dir, child, launcher);
      assert.equal(child.stderr, '');
      assert.deepEqual(parseSettlementCloseBytes(read(dir, SETTLEMENT_CLOSE_FILE)), {
        version: 1, runId, finishedAt: meta.finished_at,
        endCause: 'infrastructure_failure', endCauseReason: null, recoveryDecision,
        reply: launcher ? null : read(dir, 'reply.txt').toString('utf8').slice(0, -1),
      });
    }));
}

test('an owned unmarked attempt answers a fresh FAIL without recording a close', () =>
  withAttempt('absent', (dir) => {
    const child = crash(dir);
    assertFreshFail(dir, child);
    assert.equal(fs.existsSync(path.join(dir, SETTLEMENT_CLOSE_FILE)), false);
    assert.equal(child.stderr, '');
  }));

function assertDiagnosticOnly(dir, child, reason) {
  const line = `run-codex: crash terminal authority denied: ${reason}`;
  assert.equal(child.stdout, '');
  assert.equal(child.stderr, `${line}\n`);
  assert.equal(read(dir, 'stderr.log').toString('utf8'), `\n${line}\n`);
  for (const file of ['meta.json', 'reply.txt']) {
    assert.equal(fs.existsSync(path.join(dir, file)), false, file);
  }
  assert.equal(JSON.parse(read(dir, 'status.json').toString('utf8')).state, 'running');
}

for (const [marker, owned, reason] of [
  ['marked', false, 'missing-credential'],
  ['unusable', true, 'marker-integrity'],
]) {
  test(`a fresh crash with ${reason} only logs the denial`, () => withAttempt(marker, (dir) => {
    const child = crash(dir, { owned });
    assertDiagnosticOnly(dir, child, reason);
    assert.equal(fs.existsSync(path.join(dir, SETTLEMENT_CLOSE_FILE)), false);
  }));
}

test('an existing close denies a marked fresh FAIL and stays byte-identical', kernelTests, () =>
  withAttempt('marked', (dir) => {
    const before = settlementCloseBytes({
      version: 1, runId, finishedAt: '2026-12-04T20:05:00.000Z', endCause: 'completed',
      endCauseReason: null, recoveryDecision, reply: 'Earlier reply',
    });
    const child = crash(dir, { saveCredential: true, closeBytes: before });

    assertDiagnosticOnly(dir, child, 'close-present');
    assert.deepEqual(read(dir, SETTLEMENT_CLOSE_FILE), before);
  }));

// The subprocess cases install the handler with an explicit route; this pins the production
// wiring that derives it from argv, so a worker never freezes null and a launcher never text.
test('the command entry passes the reply route from the worker sentinel', () => {
  const source = fs.readFileSync(new URL(runnerUrl), 'utf8');
  assert.match(source, /const workerDirFrom = \(argv\) => argv\[0\] === '--worker' \? argv\[1\] : null;/);
  assert.match(source, /installRunnerCrashBoundary\(Boolean\(workerDirFrom\(argv\)\)\);/);
  assert.match(source, /const workerDir = workerDirFrom\(argv\);/);
});
