/** OW-134 B3: coordinates live sandbox checks and admission without publishing probe observations. */
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { sandboxModeFor } from './codex-args.mjs';
import { EXIT } from './exit-codes.mjs';
import { WINDOWS_SANDBOX } from './sandbox-flags.mjs';
import {
  SANDBOX_PROBE_POLICY_REVISION, sandboxModeKey, sandboxSetupIdentity, sandboxSetupKey,
} from './sandbox-setup-identity.mjs';
import { runSandboxSetupTransaction } from './sandbox-setup-transaction.mjs';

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

function rejectRecordHit() {
  throw new Error('Sandbox admission requires a live probe');
}

export async function admitThroughSandboxSetup({
  agent, codex, check, admit, platform = process.platform, env, root,
  waitMs = 5000, now = Date.now, transaction = runSandboxSetupTransaction,
}) {
  if (typeof codex?.executable !== 'string' || !codex.executable) {
    throw new TypeError('admitThroughSandboxSetup requires the Codex identity from the availability check');
  }
  const admitLive = async () => ({ value: await admit(await check()) });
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

  const state = await transaction({ setupKey, modeKey, codexHome: identity.codexHome, root, waitMs, now }, {
    check,
    async admit({ source, result }) {
      if (source !== 'live') rejectRecordHit();
      // The record goes ready without an observation until b3c can return the admitted run folder.
      return { value: await admit(result) };
    },
  });

  switch (state.state) {
    case 'unsupported': return admitLive();
    case 'checked': {
      const { value, publication } = state;
      if (publication.state !== 'failed') return { value };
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
    case 'contended': return deferredRefusal('sandbox-setup-check-contended', { seconds: waitMs / 1000 });
    case 'storage-failed': return storageRefusal(state.error);
    case 'hit': return rejectRecordHit();
    default: throw new Error(`Unknown sandbox admission state: ${state.state}`);
  }
}
