import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ORDER_DIAGNOSTICS, orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { admitThroughSandboxSetup } from '../../src/home/lib/runner/sandbox-admission.mjs';
import { startStartupDeadline } from '../../src/home/lib/runner/startup-timing.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const retryAt = '2026-12-16T12:02:00.000Z';
const reason = 'The flagged sandbox probe timed out.';
const retry = `A new sandbox check can start at ${retryAt} (2 seconds left).`;
const noRun = 'The run folder was not created; quota was not spent.';
const deferredAction = 'sandbox-setup-deferred';
const recordAction = 'sandbox-setup-record';
const actionRows = {
  [deferredAction]: 'Action: nothing was started and no quota was spent. '
    + 'Wait until the time named above, or a few seconds if another check holds the lock, then repeat the same order unchanged once. '
    + 'If you get the same refusal again, show the output to the operator and hand the order to the next executor.',
  [recordAction]: 'Action: nothing was started and no quota was spent. Repeating the order will not help. '
    + 'Show the output to the operator, who can run llm-bridge doctor. Hand the order to the next executor if it cannot wait.',
};

const cases = [
  ['sandbox-setup-check-deferred', { retryAt, seconds: 2 }, { state: 'deferred', retryAt }, deferredAction,
    `An earlier sandbox check did not finish cleanly.\n\n${retry}`],
  ['sandbox-setup-check-interrupted', { reason, retryAt, seconds: 2 },
    { state: 'interrupted', result: { reason }, retryAt }, deferredAction,
    `This sandbox check did not finish cleanly.\n\n${reason}\n\n${retry}`],
  ['sandbox-setup-check-interrupted', { retryAt, seconds: 2 }, { state: 'interrupted', result: {}, retryAt }, deferredAction,
    `This sandbox check did not finish cleanly.\n\n${retry}`],
  ['sandbox-setup-check-contended', { seconds: 34.125 }, { state: 'contended', waitedMs: 34_125 }, deferredAction,
    'The launch ran out of time for sandbox admission after waiting 34.125 seconds for the setup lock. '
    + 'Repeating the same order is safe and costs nothing.'],
  ['sandbox-setup-storage-failed', { detail: 'access denied' },
    { state: 'storage-failed', error: new Error('access denied') }, recordAction,
    'The shared sandbox setup record could not be read or written: access denied'],
];

const unexpected = () => assert.fail('refusal ran a live callback');

for (const [key, values, transactionResult, action, expected] of cases) {
  test(`sandbox admission renders ${key} and its action${key.endsWith('interrupted') && !values.reason ? ' without a reason' : ''}`, async () => {
    const root = makeTempTree('sandbox-admission-text-');
    if (values.reason) {
      assert.equal(orderDiagnosticMessage('sandbox-probe-reason', { variant: 'timeout', form: 'flagged' }), reason);
    }
    const result = await admitThroughSandboxSetup({
      agent: 'codex-build', codex: { executable: 'fixture-codex', versionLine: 'codex-cli 1.2.3' },
      check: unexpected, admit: unexpected, platform: 'win32', env: { CODEX_HOME: root }, root,
      deadline: startStartupDeadline(), now: () => Date.parse(retryAt) - 1001, transaction: () => transactionResult,
    });
    assert.equal(ORDER_DIAGNOSTICS[key].category, 'host-state');
    assert.equal(orderDiagnosticMessage(key, values), expected);
    assert.equal(orderDiagnosticMessage('run-not-created'), noRun);
    assert.deepEqual(result, { refusal: { text: `${expected}\n\n${noRun}`, action, exit: 1 } });
    assert.equal(orderDiagnosticMessage('next-action', { variant: result.refusal.action }), actionRows[action]);
  });
}

test('publication warning names the storage error without adding a refusal or action row', async () => {
  const root = makeTempTree('sandbox-admission-warning-');
  const value = Symbol('admitted');
  const result = await admitThroughSandboxSetup({
    agent: 'codex-build', codex: { executable: 'fixture-codex', versionLine: 'codex-cli 1.2.3' },
    check: () => ({ outcome: 'alive' }), admit: () => ({ value }), platform: 'win32', env: { CODEX_HOME: root }, root,
    deadline: startStartupDeadline(),
    async transaction(_options, callbacks) {
      const result = await callbacks.check();
      const admitted = await callbacks.admit({ source: 'live', result });
      return { state: 'checked', result, ...admitted, publication: { state: 'failed', error: new Error('write denied') } };
    },
  });
  const warning = 'The run was admitted, but the shared sandbox setup record could not be finalized: write denied';
  assert.equal(orderDiagnosticMessage('sandbox-setup-publication-failed', { detail: 'write denied' }), warning);
  assert.deepEqual(result, { value, warning });
});
