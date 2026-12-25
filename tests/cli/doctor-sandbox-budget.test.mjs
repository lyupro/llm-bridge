/** OW-150 D2: doctor budgets its lock wait and both sandbox modes from one deadline. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { sandboxChecks } from '../../cli/doctor-sandbox.mjs';
import { kernelLockStrategy, tryHoldSocket } from '../../src/home/lib/kernel-lock.mjs';
import {
  refreshSandboxSetupTransaction, sandboxSetupLockAddress,
} from '../../src/home/lib/runner/sandbox-setup-transaction.mjs';
import { startStartupDeadline } from '../../src/home/lib/runner/startup-timing.mjs';
import { withTempTree } from '../temp-tree.mjs';

const codex = { executable: path.resolve('fixture-codex'), versionLine: 'codex-cli fixture' };
const alive = { outcome: 'alive', reason: 'Probe completed.', attempts: [{ completion: 'closed' }] };
const unexpected = () => assert.fail('an unstarted mode must not be probed');
const supported = { skip: kernelLockStrategy() === null && 'kernel lock unavailable' };

function doctorRefresh(cwd) {
  const setupKey = 'a'.repeat(64);
  const root = path.join(cwd, 'records');
  return {
    address: sandboxSetupLockAddress(root, setupKey),
    loadSandboxSetup: async () => ({ sandboxSetup: {
      refreshSandboxSetup({ waitMs }, callbacks) {
        return refreshSandboxSetupTransaction({ root, setupKey, codexHome: cwd, waitMs }, callbacks);
      },
    } }),
  };
}

for (const [spentMs, waitMs] of [[0, 55_000], [60_000, 23_000]]) {
  test(`doctor asks the installed home for ${waitMs} ms after spending ${spentMs} ms`, async () => {
    await withTempTree('doctor-sandbox-budget-', async (cwd) => {
      let time = 0;
      const deadline = startStartupDeadline({ clock: () => time });
      const modes = [];
      let held = false;
      const rows = await sandboxChecks({
        codexAvailable: true, codex, cwd, platform: 'win32', deadline,
        async loadSandboxSetup() {
          time += spentMs;
          return { sandboxSetup: {
            async refreshSandboxSetup(options, callbacks) {
              assert.deepEqual(options, { env: process.env, waitMs });
              assert.deepEqual(Object.keys(callbacks), ['check']);
              held = true;
              const result = await callbacks.check();
              held = false;
              return { state: 'checked', result, publication: { state: 'skipped', reason: 'force-live' } };
            },
          } };
        },
        probe(options) {
          assert.equal(held, true);
          assert.equal(options.deadline, deadline);
          modes.push(options.agent);
          return alive;
        },
      });
      assert.deepEqual(modes, ['codex-scout', 'codex-build']);
      assert.deepEqual(rows.map(({ status }) => status), ['ok', 'ok', 'ok']);
    });
  });
}

for (const firstFits of [false, true]) {
  test(`doctor warns about each unstarted mode when the first mode ${firstFits ? 'fits' : 'cannot fit'}`, supported, async () => {
    await withTempTree('doctor-sandbox-unstarted-', async (cwd) => {
      let time = 0;
      const deadline = startStartupDeadline({ inheritedMs: firstFits ? 32_000 : 31_999, clock: () => time });
      const { loadSandboxSetup } = doctorRefresh(cwd);
      const modes = [];
      const rows = await sandboxChecks({
        codexAvailable: true, codex, cwd, platform: 'win32', deadline, loadSandboxSetup,
        probe: firstFits ? ({ agent }) => {
          modes.push(agent);
          time += 1;
          return alive;
        } : unexpected,
      });
      assert.deepEqual(modes, firstFits ? ['codex-scout'] : []);
      assert.deepEqual(rows.map(({ status }) => status), [firstFits ? 'ok' : 'warn', 'warn', 'ok']);
      if (firstFits) assert.match(rows[0].value, /^Probe completed; probed folder/);
      for (const row of rows.slice(firstFits ? 1 : 0, 2)) {
        assert.match(row.value, /ran out of time; rerun llm-bridge doctor/);
      }
      assert.match(rows[2].value, /^cleared; the next run probes the sandbox once$/);
    });
  });
}

test('doctor warns on time exhaustion between clean subprocesses', supported, async () => {
  await withTempTree('doctor-sandbox-probe-budget-', async (cwd) => {
    const deadline = startStartupDeadline({ clock: () => 0 });
    const { loadSandboxSetup } = doctorRefresh(cwd);
    const modes = [];
    const rows = await sandboxChecks({
      codexAvailable: true, codex, cwd, platform: 'win32', deadline, loadSandboxSetup,
      probe({ agent }) {
        modes.push(agent);
        return {
          ...alive, outcome: 'budget-exhausted', reason: 'The sandbox check ran out of time before the version probe.',
        };
      },
    });
    assert.deepEqual(modes, ['codex-scout']);
    assert.deepEqual(rows.map(({ status }) => status), ['warn', 'warn', 'ok']);
    assert.match(rows[0].value, /ran out of time before the version probe; rerun llm-bridge doctor/);
    assert.match(rows[1].value, /not probed: the sandbox check ran out of time; rerun llm-bridge doctor/);
  });
});

test('a held setup lock warns even when doctor has no wait left', supported, async () => {
  await withTempTree('doctor-sandbox-held-', async (cwd) => {
    const deadline = startStartupDeadline({ inheritedMs: 32_000, clock: () => 0 });
    const { address, loadSandboxSetup } = doctorRefresh(cwd);
    const release = await tryHoldSocket(address);
    assert.equal(typeof release, 'function');
    try {
      const rows = await sandboxChecks({
        codexAvailable: true, codex, cwd, platform: 'win32', deadline, loadSandboxSetup, probe: unexpected,
      });
      assert.deepEqual(rows.map(({ status }) => status), ['warn', 'warn', 'warn']);
      for (const row of rows) assert.match(row.value, /another sandbox check holds the setup lock/);
    } finally {
      await release();
    }
  });
});
