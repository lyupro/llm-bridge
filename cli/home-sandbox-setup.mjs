/** Loads the installed home's sandbox setup API because that home owns every check under OW-134 D5. */
import { loadHomeModule } from './home-module.mjs';

const EXPECTED_SANDBOX_SETUP_PROTOCOL = 1;

function validateSandboxSetup({ SANDBOX_SETUP_PROTOCOL, refreshSandboxSetup }) {
  if (SANDBOX_SETUP_PROTOCOL !== EXPECTED_SANDBOX_SETUP_PROTOCOL) {
    throw new Error(`SANDBOX_SETUP_PROTOCOL must be ${EXPECTED_SANDBOX_SETUP_PROTOCOL}`);
  }
  if (typeof refreshSandboxSetup !== 'function') throw new Error('refreshSandboxSetup is not a function');
  return { refreshSandboxSetup };
}

export async function loadHomeSandboxSetup(command, options = {}) {
  const result = await loadHomeModule({
    command,
    what: 'the sandbox setup API',
    relativePath: 'lib/runner/sandbox-setup-transaction.mjs',
    validate: validateSandboxSetup,
    homeRoot: options.homeRoot,
  });
  if ('error' in result) return result;
  return { sandboxSetup: result.value, root: result.root };
}
