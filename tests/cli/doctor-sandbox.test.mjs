/** Guards the Plan_78 B2b doctor preflight after three dead sandboxes were discovered only on orders. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { sandboxChecks } from '../../cli/doctor-sandbox.mjs';
import { check } from '../../cli/doctor-format.mjs';
import { diagnose } from '../../cli/doctor.mjs';
import { repositoryRoot } from '../../cli/hosts.mjs';
import { formatSandboxDiagnosis } from '../../src/home/lib/runner/sandbox-diagnosis.mjs';
import { startStartupDeadline } from '../../src/home/lib/runner/startup-timing.mjs';
import { codexProbe, ownPackage, honestInstalledFixture } from './doctor-fixtures.mjs';
import { withTempTree } from '../temp-tree.mjs';

const codex = { executable: path.resolve('fixture-codex'), versionLine: 'codex-cli 1.2.3' };

const loadSetupHome = async (_command, { homeRoot }) => ({
  root: homeRoot ?? process.cwd(),
  sandboxSetup: {
    refreshSandboxSetup: async (_options, { check: run }) => ({
      state: 'checked', result: await run(), publication: { state: 'skipped', reason: 'force-live' },
    }),
  },
});

const diagnosis = {
  sources: ['sandbox.log', 'setup_error.json'],
  attributed: true,
  lines: ['runtime read/execute validation failed'],
  setupError: { text: '{"error":"locked file"}', changed: true },
  signature: { summary: 'Runtime file is locked.', repair: 'Close the file holder and retry.' },
};

test('a full-sentence probe reason joins the folder clause without a stray period', async () => {
  await withTempTree('doctor-sandbox-period-', async (cwd) => {
    const rows = await sandboxChecks({
      codexAvailable: true, codex, cwd, platform: 'win32',
      loadSandboxSetup: loadSetupHome,
      probe: async () => ({ outcome: 'alive', reason: 'The Codex sandbox started a process.' }),
    });
    for (const row of rows.slice(0, 2)) {
      assert.ok(row.value.startsWith('The Codex sandbox started a process; probed folder:'), row.value);
    }
  });
});

for (const [outcome, status, expected] of [
  ['alive', 'ok', 'probe reason; probed folder:'],
  ['dead', 'fail', 'probe reason\n'],
  ['skipped', 'warn', "not probed on darwin: the package has never observed this platform's sandbox"],
]) {
  test(`${outcome} maps to ${status} and names the folder`, async () => {
    await withTempTree('doctor-sandbox-outcome-', async (cwd) => {
      const calls = [];
      const rows = await sandboxChecks({
        codexAvailable: true, codex, cwd, platform: 'darwin',
        loadSandboxSetup: () => assert.fail('must not load the sandbox setup module on darwin'),
        probe: async ({ agent }) => {
          calls.push(agent);
          return { outcome, reason: 'probe reason', diagnosis };
        },
      });
      assert.deepEqual(calls, ['codex-scout', 'codex-build']);
      assert.deepEqual(rows.map(({ key }) => key), ['sandbox:read-only', 'sandbox:workspace-write', 'sandboxCache']);
      for (const row of rows.slice(0, 2)) {
        assert.equal(row.status, status);
        assert.ok(row.value.startsWith(expected), row.value);
        assert.ok(row.value.includes(`${cwd} (current folder)`));
      }
      assert.deepEqual(rows[2], check('sandboxCache', 'warn', 'not touched: the shared sandbox record is Windows-only (darwin)'));
    });
  });
}

test('an inconclusive read-only probe warns without starting workspace-write', async () => {
  await withTempTree('doctor-sandbox-inconclusive-', async (cwd) => {
    const calls = [];
    const rows = await sandboxChecks({ codex, cwd, loadSandboxSetup: loadSetupHome, probe: async ({ agent }) => {
      calls.push(agent);
      return { outcome: 'inconclusive', reason: 'timed out.' };
    } });
    assert.deepEqual(calls, ['codex-scout']);
    assert.deepEqual(rows.slice(0, 2).map(({ key, status }) => ({ key, status })), [
      { key: 'sandbox:read-only', status: 'warn' },
      { key: 'sandbox:workspace-write', status: 'warn' },
    ]);
    assert.equal(rows[0].value, `readiness not established: timed out; probed folder: ${cwd} (current folder)`);
    assert.equal(rows[1].value, `not probed: the read-only probe was inconclusive; rerun llm-bridge doctor; probed folder: ${cwd} (current folder)`);
  });
});

test('dead prints each shared diagnosis row indented and tells the operator to rerun doctor', async () => {
  await withTempTree('doctor-sandbox-diagnosis-', async (cwd) => {
    const rows = await sandboxChecks({
      codex, cwd, loadSandboxSetup: loadSetupHome,
      probe: async () => ({ outcome: 'dead', reason: 'cannot start', diagnosis }),
    });
    const expected = [
      'cannot start',
      ...formatSandboxDiagnosis(diagnosis).map((line) => `    ${line}`),
      '    Repair the host sandbox and rerun llm-bridge doctor.',
      `    Probed folder: ${cwd} (current folder)`,
    ].join('\n');
    assert.deepEqual(rows.slice(0, 2).map(({ value }) => value), [expected, expected]);
  });
});

for (const result of [
  { outcome: 'dead', reason: 'cannot start', diagnosis: null },
  { outcome: 'dead', reason: 'cannot start' },
]) {
  test(`dead with ${'diagnosis' in result ? 'null' : 'absent'} diagnosis prints the fallback`, async () => {
    await withTempTree('doctor-sandbox-fallback-', async (cwd) => {
      const rows = await sandboxChecks({ codex, cwd, loadSandboxSetup: loadSetupHome, probe: async () => result });
      for (const row of rows.slice(0, 2)) {
        assert.equal(row.status, 'fail');
        assert.ok(row.value.includes('\n    No sandbox log diagnosis is available.\n'));
        assert.ok(row.value.includes('\n    Repair the host sandbox and rerun llm-bridge doctor.'));
      }
    });
  });
}

test('scout resolves before build starts and both receive the shared mapping and 15000 ms budget', async () => {
  await withTempTree('doctor-sandbox-sequential-', async (cwd) => {
    const homeRoot = path.join(cwd, 'installed-home');
    const events = [];
    const started = Promise.withResolvers();
    const first = Promise.withResolvers();
    const deadline = startStartupDeadline({ clock: () => 0 });
    const pending = sandboxChecks({
      codexAvailable: true, codex, cwd, homeRoot, platform: 'win32', deadline,
      loadSandboxSetup: async (command, options) => {
        assert.equal(command, 'doctor');
        assert.deepEqual(options, { homeRoot });
        return {
          root: homeRoot,
          sandboxSetup: {
            refreshSandboxSetup: async (refreshOptions, { check: run }) => {
              assert.deepEqual(refreshOptions, { env: process.env, waitMs: 55_000 });
              events.push('locked');
              const result = await run();
              events.push('released');
              return { state: 'checked', result, publication: { state: 'skipped', reason: 'force-live' } };
            },
          },
        };
      },
      probe: async (options) => {
        events.push(`start:${options.agent}`);
        assert.deepEqual(options, {
          agent: events.length === 2 ? 'codex-scout' : 'codex-build',
          repo: cwd, platform: 'win32', timeoutMs: 15000, codex, deadline,
        });
        if (options.agent === 'codex-scout') {
          started.resolve();
          await first.promise;
        }
        events.push(`resolved:${options.agent}`);
        return { outcome: 'alive', reason: 'started' };
      },
    });
    try {
      await Promise.race([started.promise, pending]);
      assert.deepEqual(events, ['locked', 'start:codex-scout']);
    } finally {
      first.resolve();
    }
    const rows = await pending;
    assert.deepEqual(events, [
      'locked', 'start:codex-scout', 'resolved:codex-scout', 'start:codex-build', 'resolved:codex-build', 'released',
    ]);
    assert.deepEqual(rows, [
      check('sandbox:read-only', 'ok', `started; probed folder: ${cwd} (current folder)`),
      check('sandbox:workspace-write', 'ok', `started; probed folder: ${cwd} (current folder)`),
      check('sandboxCache', 'ok', 'cleared; the next run probes the sandbox once'),
    ]);
  });
});

const loadError = 'cannot load sandbox setup API in fixture-home. Run llm-bridge update.';
for (const [failure, expectedWarning, notProbed] of [
  ['contended', 'another sandbox check holds the setup lock; shared sandbox record was not touched; rerun llm-bridge doctor',
    'another sandbox check holds the setup lock; rerun llm-bridge doctor'],
  ['publication failed', 'the result could not be recorded, so the next check may wait up to two minutes: access denied'],
  ['load failed', `shared sandbox record was not touched: ${loadError}`, loadError],
  ['lock failed', 'sandbox setup lock could not be acquired; shared sandbox record was not touched: access denied',
    'sandbox setup lock could not be acquired: access denied; rerun llm-bridge doctor'],
]) {
  test(`a ${failure} cache refresh ${notProbed ? 'skips both probes' : 'returns both probe rows'} and warns`, async () => {
    await withTempTree('doctor-sandbox-cache-warning-', async (cwd) => {
      const calls = [];
      const rows = await sandboxChecks({
        codexAvailable: true, codex, cwd, platform: 'win32',
        loadSandboxSetup: async () => {
          calls.push('load');
          if (failure === 'load failed') {
            return { error: loadError };
          }
          return {
            root: path.join(cwd, 'fixture-home'),
            sandboxSetup: {
              refreshSandboxSetup: async (_options, { check: run }) => {
                calls.push('refresh');
                if (failure === 'lock failed') throw new Error('access denied');
                if (failure === 'publication failed') {
                  const result = await run();
                  calls.push('released');
                  return { state: 'checked', result, publication: { state: 'failed', error: new Error('access denied') } };
                }
                return { state: failure };
              },
            },
          };
        },
        probe: async ({ agent }) => {
          calls.push(agent);
          return { outcome: 'alive', reason: 'started' };
        },
      });
      const beforeProbes = failure === 'load failed' ? ['load'] : ['load', 'refresh'];
      const expectedCalls = notProbed ? beforeProbes : [...beforeProbes, 'codex-scout', 'codex-build'];
      if (failure === 'publication failed') expectedCalls.push('released');
      assert.deepEqual(calls, expectedCalls);
      const folder = `${cwd} (current folder)`;
      const value = notProbed ? `not probed: ${notProbed}; folder: ${folder}` : `started; probed folder: ${folder}`;
      const status = notProbed ? 'warn' : 'ok';
      assert.deepEqual(rows, [
        check('sandbox:read-only', status, value),
        check('sandbox:workspace-write', status, value),
        check('sandboxCache', 'warn', expectedWarning),
      ]);
    });
  });
}

test('a live probe failure under the setup lock does not restart the probes', async () => {
  const failure = new Error('probe failed');
  let probes = 0;
  await assert.rejects(sandboxChecks({
    codexAvailable: true, codex, platform: 'win32', loadSandboxSetup: loadSetupHome,
    probe: async () => {
      probes++;
      throw failure;
    },
  }), failure);
  assert.equal(probes, 1);
});

test('custom timeout reaches both probes', async () => {
  await withTempTree('doctor-sandbox-timeout-', async (cwd) => {
    const timeouts = [];
    await sandboxChecks({ codex, cwd, timeoutMs: 1234, loadSandboxSetup: loadSetupHome, probe: async ({ timeoutMs }) => {
      timeouts.push(timeoutMs);
      return { outcome: 'alive', reason: 'started' };
    } });
    assert.deepEqual(timeouts, [1234, 1234]);
  });
});

test('available Codex without an identity rejects before taking the setup lock', async () => {
  await assert.rejects(sandboxChecks({
    codexAvailable: true, platform: 'win32',
    loadSandboxSetup: () => assert.fail('must not load the setup lock without a Codex identity'),
    probe: () => assert.fail('must not probe without a Codex identity'),
  }), {
    name: 'TypeError',
    message: 'sandboxChecks requires the Codex identity when Codex is available',
  });
});

test('unavailable Codex never invokes the probe and warns for both forms', async () => {
  await withTempTree('doctor-sandbox-unavailable-', async (cwd) => {
    const rows = await sandboxChecks({
      cwd, codexAvailable: false, platform: 'win32', probe: () => assert.fail('must not probe unavailable CLI'),
      loadSandboxSetup: () => assert.fail('must not load the sandbox setup module without Codex'),
    });
    assert.equal(rows.length, 3);
    for (const row of rows.slice(0, 2)) {
      assert.equal(row.status, 'warn');
      assert.ok(row.value.startsWith('not probed: Codex CLI is unavailable'));
      assert.ok(row.value.includes(`${cwd} (current folder)`));
    }
    assert.deepEqual(rows[2], check('sandboxCache', 'warn', 'not touched: Codex CLI is unavailable'));
  });
});

test('a subfolder probes its git repository root and names it as a git repository', async () => {
  await withTempTree('doctor-sandbox-git-', async (root) => {
    await fs.mkdir(path.join(root, '.git'));
    const cwd = path.join(root, 'sub', 'folder');
    await fs.mkdir(cwd, { recursive: true });
    const repos = [];
    const rows = await sandboxChecks({ codex, cwd, loadSandboxSetup: loadSetupHome, probe: async ({ repo }) => {
      repos.push(repo);
      return { outcome: 'alive', reason: 'started' };
    } });
    assert.deepEqual(repos, [root, root]);
    for (const row of rows.slice(0, 2)) assert.ok(row.value.includes(`${root} (git repository)`));
  });
});

test('outside git probes the current folder itself', async () => {
  await withTempTree('doctor-sandbox-folder-', async (cwd) => {
    const repos = [];
    const rows = await sandboxChecks({ codex, cwd, loadSandboxSetup: loadSetupHome, probe: async ({ repo }) => {
      repos.push(repo);
      return { outcome: 'alive', reason: 'started' };
    } });
    assert.deepEqual(repos, [cwd, cwd]);
    for (const row of rows.slice(0, 2)) assert.ok(row.value.includes(`${cwd} (current folder)`));
  });
});

test('cwd and platform defaults reach the probe', async () => {
  const calls = [];
  await sandboxChecks({ codex, loadSandboxSetup: loadSetupHome, probe: async (options) => {
    calls.push(options);
    return { outcome: 'alive', reason: 'started' };
  } });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.repo, repositoryRoot(process.cwd()));
    assert.equal(call.platform, process.platform);
  }
});

test('diagnose injects sandbox rows immediately after Codex; fail exits 1 and warn preserves the baseline', async (t) => {
  const { host } = await honestInstalledFixture(t);
  await withTempTree('doctor-sandbox-runs-', async (runsRoot) => {
    const previous = process.env.LLM_BRIDGE_RUNS_ROOT;
    process.env.LLM_BRIDGE_RUNS_ROOT = runsRoot;
    try {
      const options = {
        host, codexProbe, currentPackage: ownPackage,
        bridgeProbe: () => ({ available: true, value: 'fixture' }),
        hostVersion: null, contractRecord: null, handbackWitnessRecord: null,
        dispatcherModelRecord: null, dispatcherContractRecord: null, observations: [],
      };
      const baseline = await diagnose(options);
      assert.equal(baseline.exitCode, 0);
      assert.ok(!baseline.checks.some(({ key }) => key.startsWith('sandbox:')));
      for (const status of ['fail', 'warn']) {
        const sandbox = async (input) => {
          assert.deepEqual(input, {
            codexAvailable: true, codex: { executable: undefined, versionLine: undefined }, homeRoot: host.brandRoot,
          });
          await Promise.resolve();
          return [check('sandbox:workspace-write', status, 'fixture sandbox')];
        };
        const result = await diagnose({ ...options, sandbox });
        assert.equal(result.exitCode, status === 'fail' ? 1 : baseline.exitCode);
        const index = result.checks.findIndex(({ key }) => key === 'codex');
        assert.equal(result.checks[index + 1].key, 'sandbox:workspace-write');
        assert.equal(result.checks[index + 2].key, 'node');
      }
      const unavailable = await diagnose({
        ...options, codexProbe: () => ({ available: false, value: 'not found' }),
        sandbox: async (input) => {
          assert.deepEqual(input, { codexAvailable: false, codex: null, homeRoot: host.brandRoot });
          return [];
        },
      });
      assert.equal(unavailable.exitCode, baseline.exitCode);
    } finally {
      if (previous === undefined) delete process.env.LLM_BRIDGE_RUNS_ROOT;
      else process.env.LLM_BRIDGE_RUNS_ROOT = previous;
    }
  });
});

test('doctor command starts the diagnosis deadline after the optional contract probe and passes it to sandboxChecks', async () => {
  const source = await fs.readFile(new URL('../../cli/doctor-command.mjs', import.meta.url), 'utf8');
  assert.match(source, /import\s*\{\s*sandboxChecks\s*\}\s*from\s*['"]\.\/doctor-sandbox\.mjs['"]/);
  // Plan_80 E11/E12/E19/E32: live log and shared evidence checks are injected beside the sandbox probe.
  // OW-116 D4: only the public doctor command turns live-catalog reconciliation on.
  const contractProbe = source.indexOf('await probeContract(');
  assert.ok(contractProbe >= 0 && contractProbe < source.indexOf('const deadline = startStartupDeadline();'));
  assert.match(source, /const deadline = startStartupDeadline\(\);\s*const result = await diagnose\(\{\s*host,\s*reconcileCatalog:\s*true,\s*sandbox:\s*\(input\) => sandboxChecks\(\{ \.\.\.input, deadline \}\),\s*sessionLog:\s*sessionLogCheck,\s*silenceCalibration:\s*silenceCalibrationCheck,\s*silenceWatchdogShadow:\s*silenceWatchdogShadowCheck,\s*recoveryBudgetDrift:\s*recoveryBudgetDriftCheck,\s*recoveryEnablingGates:\s*recoveryEnablingGatesCheck,\s*adviseDeadline:\s*adviseDeadlineCheck\s*\}\)/);
});
