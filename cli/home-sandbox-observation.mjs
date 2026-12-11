/** Loads the installed home's sandbox observation API because that home owns its cache (OW-134b2). */
import { loadHomeModule } from './home-module.mjs';

const EXPECTED_SANDBOX_OBSERVATION_PROTOCOL = 1;

function validateSandboxObservation({ SANDBOX_OBSERVATION_PROTOCOL, sandboxSetupIdentity, refreshSandboxSetup }) {
  if (SANDBOX_OBSERVATION_PROTOCOL !== EXPECTED_SANDBOX_OBSERVATION_PROTOCOL) {
    throw new Error(`SANDBOX_OBSERVATION_PROTOCOL must be ${EXPECTED_SANDBOX_OBSERVATION_PROTOCOL}`);
  }
  if (typeof sandboxSetupIdentity !== 'function') throw new Error('sandboxSetupIdentity is not a function');
  if (typeof refreshSandboxSetup !== 'function') throw new Error('refreshSandboxSetup is not a function');
  return { sandboxSetupIdentity, refreshSandboxSetup };
}

export async function loadHomeSandboxObservation(command, options = {}) {
  const result = await loadHomeModule({
    command,
    what: 'the sandbox observation API',
    relativePath: 'lib/runner/sandbox-observation.mjs',
    validate: validateSandboxObservation,
    homeRoot: options.homeRoot,
  });
  if ('error' in result) return result;
  return { sandboxObservation: result.value, root: result.root };
}
