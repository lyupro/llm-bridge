/** Reports how much live-run coverage the catalog provides for the resolved runs root. */
import { readLiveCatalog } from '../src/home/lib/live-catalog.mjs';
import { check } from './doctor-format.mjs';

export function liveCatalogCheck(root) {
  const result = readLiveCatalog(root);
  switch (result.coverage) {
    case 'legacy':
      return check('liveCatalog', 'ok', 'legacy (catalog not activated, hooks scan every run)');
    case 'idle':
      return check('liveCatalog', 'ok', 'idle (0 candidates)');
    case 'candidates':
      return check('liveCatalog', 'ok', `candidates (${result.entries.length})`);
    case 'unknown':
      return check('liveCatalog', 'warn', `unknown (candidate count unavailable): ${result.reason}`);
  }
}
