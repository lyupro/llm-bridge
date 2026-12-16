/** Reports how much live-run coverage the catalog provides for the resolved runs root. */
import { check } from './doctor-format.mjs';
import { loadHomeLiveCatalog, skipLiveCatalog } from './home-live-catalog.mjs';

function coverageMessage(result) {
  switch (result.coverage) {
    case 'legacy':
      return 'legacy (catalog not activated, hooks scan every run)';
    case 'idle':
      return 'idle (0 candidates)';
    case 'candidates':
      return `candidates (${result.entries.length})`;
    case 'unknown':
      return `unknown (candidate count unavailable): ${result.reason}`;
  }
}

export async function liveCatalogCheck(root, { homeRoot, reconcile, reconcileOptions }) {
  if (skipLiveCatalog(root)) return check('liveCatalog', 'ok', coverageMessage({ coverage: 'legacy' }));

  const loaded = await loadHomeLiveCatalog('doctor', { homeRoot });
  if ('error' in loaded) return check('liveCatalog', 'warn', `unavailable: ${loaded.error}`);

  let maintenanceFailure;
  if (reconcile) {
    try {
      const result = await loaded.catalog.reconcileLiveCatalog(root, reconcileOptions);
      if (!result.applied && result.coverage !== 'legacy') maintenanceFailure = result.reason;
    } catch (error) {
      maintenanceFailure = error.message;
    }
  }

  let coverage;
  try {
    coverage = loaded.catalog.liveCatalogCoverage(root);
  } catch (error) {
    coverage = { coverage: 'unknown', reason: error.message };
  }
  const message = coverageMessage(coverage);
  if (maintenanceFailure) {
    const detail = maintenanceFailure === coverage.reason ? message : `${maintenanceFailure}; ${message}`;
    return check('liveCatalog', 'warn', `maintenance did not complete: ${detail}`);
  }
  return check('liveCatalog', coverage.coverage === 'unknown' ? 'warn' : 'ok', message);
}
