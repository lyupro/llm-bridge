/** Exposes the installed home's live catalog contract to package commands under OW-116 D4. */
import { readLiveCatalog } from './live-catalog.mjs';
import { applyLiveCatalogChange } from './live-catalog-publish.mjs';

export const LIVE_CATALOG_PROTOCOL = 1;

export function reconcileLiveCatalog(root, options) {
  return applyLiveCatalogChange(root, { kind: 'reconcile' }, options);
}

export function liveCatalogCoverage(root) {
  return readLiveCatalog(root);
}
