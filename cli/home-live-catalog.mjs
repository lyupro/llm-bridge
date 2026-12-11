/** Routes catalog operations to the installed home, the authority under OW-116 D4. */
import path from 'node:path';
import { readJsonFileSync } from '../src/home/lib/json-file.mjs';
import { ACTIVATION_FILE, ACTIVATION_STRATEGY_KEY } from '../src/home/lib/live-catalog.mjs';
import { loadHomeModule } from './home-module.mjs';

const EXPECTED_LIVE_CATALOG_PROTOCOL = 1;

function validateLiveCatalog({ LIVE_CATALOG_PROTOCOL, reconcileLiveCatalog, liveCatalogCoverage }) {
  if (LIVE_CATALOG_PROTOCOL !== EXPECTED_LIVE_CATALOG_PROTOCOL) {
    throw new Error(`LIVE_CATALOG_PROTOCOL must be ${EXPECTED_LIVE_CATALOG_PROTOCOL}`);
  }
  if (typeof reconcileLiveCatalog !== 'function') {
    throw new Error('reconcileLiveCatalog is not a function');
  }
  if (typeof liveCatalogCoverage !== 'function') {
    throw new Error('liveCatalogCoverage is not a function');
  }
  return { reconcileLiveCatalog, liveCatalogCoverage };
}

export async function loadHomeLiveCatalog(command, options = {}) {
  const result = await loadHomeModule({
    command,
    what: 'the live catalog API',
    relativePath: 'lib/live-catalog-api.mjs',
    validate: validateLiveCatalog,
    homeRoot: options.homeRoot,
  });
  if ('error' in result) return result;
  return { catalog: result.value, root: result.root };
}

export function skipLiveCatalog(root) {
  try {
    const activation = readJsonFileSync(path.join(root, ACTIVATION_FILE));
    return activation?.[ACTIVATION_STRATEGY_KEY] === 'legacy';
  } catch (error) {
    // D4 reserves every other activation result for the installed home's reader.
    return error.code === 'ENOENT';
  }
}
