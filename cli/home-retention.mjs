/** Loads the installed home's retention rules because OW-098 D4 makes prune use its transport list and age rule. */
import path from 'node:path';
import { loadHomeModule } from './home-module.mjs';

function validateRetention({ TRANSPORT_FILES, runIsOlderThan, settlementCleanupProtection }) {
  if (!Array.isArray(TRANSPORT_FILES) || TRANSPORT_FILES.length === 0
      || [...TRANSPORT_FILES].some((file) => typeof file !== 'string')) {
    throw new Error('TRANSPORT_FILES must be a non-empty array of strings');
  }
  if (typeof runIsOlderThan !== 'function') {
    throw new Error('runIsOlderThan is not a function');
  }
  if (typeof settlementCleanupProtection !== 'function') {
    throw new Error('settlementCleanupProtection is not a function');
  }
  return { TRANSPORT_FILES, runIsOlderThan, settlementCleanupProtection };
}

export async function loadHomeRetention(command, options = {}) {
  const result = await loadHomeModule({
    command,
    what: 'the retention rules',
    relativePath: 'lib/retention.mjs',
    validate: validateRetention,
    homeRoot: options.homeRoot,
  });
  if ('error' in result) return result;
  return { retention: result.value, root: result.root };
}

/** Plan_88 D1: use the same home's reader and config so automatic cleanup and prune share defaults. */
export async function loadHomeRetentionConfig(command, homeRoot) {
  const configFile = path.join(homeRoot, 'config.json');
  const result = await loadHomeModule({
    command,
    what: 'the run configuration reader',
    relativePath: 'lib/run-config.mjs',
    validate: ({ readRunConfig }) => {
      if (typeof readRunConfig !== 'function') throw new Error('readRunConfig is not a function');
      return readRunConfig;
    },
    homeRoot,
  });
  if ('error' in result) return result;

  return { retentionConfig: result.value(configFile).retention };
}
