/** OW-134 B3: use live or recorded sandbox evidence to admit a run under the setup lock. */
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { sandboxModeFor } from './codex-args.mjs';
import { EXIT } from './exit-codes.mjs';
import { WINDOWS_SANDBOX } from './sandbox-flags.mjs';
import {
  SANDBOX_PROBE_POLICY_REVISION, sandboxModeKey, sandboxSetupIdentity, sandboxSetupKey,
} from './sandbox-setup-identity.mjs';
import { runSandboxSetupTransaction } from './sandbox-setup-transaction.mjs';
import { PROBED_PLATFORMS } from './sandbox-probe.mjs';
import { startupMark } from './startup-record.mjs';
import { LAUNCH_PROBE_TIMEOUT_MS, roomForSubprocess, setupPauseMs, setupWaitMs, STARTUP_TIMING } from './startup-timing.mjs';

const errorDetail = (error) => error?.message ?? String(error);

const refusalText = (key, values) =>
  [orderDiagnosticMessage(key, values), orderDiagnosticMessage('run-not-created')].join('\n\n');

// Each refusal names its action and exit literally, so the die-action guard can check them (OW-075).
function deferredRefusal(key, values) {
  return { refusal: { text: refusalText(key, values), action: 'sandbox-setup-deferred', exit: EXIT.FAIL } };
}

function storageRefusal(error) {
  const text = refusalText('sandbox-setup-storage-failed', { detail: errorDetail(error) });
  return { refusal: { text, action: 'sandbox-setup-record', exit: EXIT.FAIL } };
}

export async function admitThroughSandboxSetup({
  agent, codex, check, admit, platform = process.platform, env, root,
  deadline, now = Date.now, transaction = runSandboxSetupTransaction,
}) {
  if (typeof codex?.executable !== 'string' || !codex.executable) {
    throw new TypeError('admitThroughSandboxSetup requires the Codex identity from the availability check');
  }
  let liveCheck;
  const checkLive = async () => {
    const started = startupMark(() => deadline?.elapsed());
    const result = await check();
    if (result?.outcome !== 'skipped') liveCheck = { started, checked: startupMark(() => deadline?.elapsed()) };
    return result;
  };
  const admitLive = async () => {
    if (deadline && PROBED_PLATFORMS.has(platform) && !roomForSubprocess(deadline, LAUNCH_PROBE_TIMEOUT_MS)) {
      return deferredRefusal('sandbox-setup-check-contended', { seconds: 0 });
    }
    const result = await checkLive();
    if (result.outcome === 'budget-exhausted') {
      return deferredRefusal('sandbox-setup-check-budget-exhausted', { reason: result.reason });
    }
    const { value } = await admit(result, 'live', { check: liveCheck });
    return { value };
  };
  if (platform !== 'win32') return admitLive();

  let identity;
  let setupKey;
  let modeKey;
  try {
    identity = sandboxSetupIdentity({ env });
    setupKey = sandboxSetupKey(identity);
    modeKey = sandboxModeKey({
      executable: codex.executable,
      version: codex.versionLine,
      backend: WINDOWS_SANDBOX[1].split('=')[1],
      sandboxMode: sandboxModeFor(agent),
      policyRevision: SANDBOX_PROBE_POLICY_REVISION,
    });
  } catch (error) {
    return storageRefusal(error);
  }

  const waitMs = Math.floor(setupWaitMs('launch', deadline));
  const notices = STARTUP_TIMING.waitingNoticesMs;
  let nextNotice = 0;
  const state = await transaction({
    setupKey, modeKey, codexHome: identity.codexHome, root, deadline, waitMs, now, pauseMs: setupPauseMs,
    onWaiting(elapsedMs) {
      while (nextNotice < notices.length && elapsedMs >= notices[nextNotice]) {
        const seconds = notices[nextNotice++] / 1000;
        const line = orderDiagnosticMessage('sandbox-setup-check-waiting', { seconds, limit: waitMs / 1000 });
        process.stderr.write(`${line}\n`);
      }
    },
  }, {
    check: checkLive,
    admit({ source, result, observation }, setup) {
      return admit(source === 'record' ? observation : result, source, {
        setup, check: source === 'live' ? liveCheck : undefined,
      });
    },
  });

  switch (state.state) {
    case 'unsupported': return admitLive();
    case 'checked': {
      const { value, publication } = state;
      if (publication.state !== 'failed' || state.result.outcome !== 'alive') return { value };
      return { value, warning: orderDiagnosticMessage('sandbox-setup-publication-failed', {
        detail: errorDetail(publication.error),
      }) };
    }
    case 'deferred':
    case 'interrupted': {
      const { retryAt } = state;
      const seconds = Math.max(0, Math.ceil((Date.parse(retryAt) - now()) / 1000));
      if (state.state === 'deferred') {
        return deferredRefusal('sandbox-setup-check-deferred', { retryAt, seconds });
      }
      return deferredRefusal('sandbox-setup-check-interrupted', { reason: state.result?.reason, retryAt, seconds });
    }
    case 'contended': return deferredRefusal('sandbox-setup-check-contended', { seconds: state.waitedMs / 1000 });
    case 'budget-exhausted': return deferredRefusal('sandbox-setup-check-budget-exhausted', { reason: state.result.reason });
    case 'storage-failed': return storageRefusal(state.error);
    case 'hit': return { value: state.value };
    default: throw new Error(`Unknown sandbox admission state: ${state.state}`);
  }
}
