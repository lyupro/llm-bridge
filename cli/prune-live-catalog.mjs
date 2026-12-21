/** Decides whether the live catalog allows a confirmed deletion. */
import { loadHomeLiveCatalog, skipLiveCatalog } from './home-live-catalog.mjs';

function detail(reason) {
  return String(reason?.message ?? reason).replace(/[\r\n\u2028\u2029]+/g, ' ');
}

function reconciliationError(reason) {
  return `live catalog reconciliation did not complete (${detail(reason)}); nothing deleted`;
}

function coverageError(reason) {
  return `live catalog coverage is unknown (${detail(reason)}); nothing deleted`;
}

function locatorKey(locator) {
  return process.platform === 'win32' ? locator.toLowerCase() : locator;
}

function actionCatalogError(catalog, root, action, reconciled) {
  try {
    // A registration after reconciliation must still protect the action that covers it.
    const coverage = catalog.liveCatalogCoverage(root);
    if (coverage.coverage === 'legacy') return null;
    if (coverage.coverage !== 'idle' && coverage.coverage !== 'candidates') {
      return coverageError(coverage.reason ?? 'invalid coverage result');
    }
    // Activation can return to catalog mode after the home skipped reconciliation in legacy mode.
    if (!reconciled) return reconciliationError('catalog activation changed');
    if (coverage.coverage === 'idle') return null;

    const runs = action.kind === 'run' ? [action.run] : action.runs;
    const targets = new Set(runs.map((run) => locatorKey(`${action.project}/${run}`)));
    const listed = coverage.entries.find(({ locator }) => targets.has(locatorKey(locator)));
    return listed ? `live catalog still lists "${listed.locator}"; nothing deleted` : null;
  } catch (error) {
    return coverageError(error);
  }
}

export async function preparePruneLiveCatalog(root, homeRoot) {
  if (skipLiveCatalog(root)) return {};

  const loaded = await loadHomeLiveCatalog('prune', { homeRoot });
  if ('error' in loaded) return loaded;

  const { catalog } = loaded;
  try {
    // OW-116 D4 needs the terminal evidence before deletion. The home releases its lock on return.
    const result = await catalog.reconcileLiveCatalog(root);
    if (result.coverage === 'unknown') return { error: coverageError(result.reason) };
    const reconciled = result.applied === true;
    if (!reconciled && result.coverage !== 'legacy') {
      return { error: reconciliationError(result.reason ?? 'invalid reconciliation result') };
    }
    return { checkAction: (action) => actionCatalogError(catalog, root, action, reconciled) };
  } catch (error) {
    return { error: reconciliationError(error) };
  }
}
