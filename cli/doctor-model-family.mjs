/**
 * Previews the configured family roles using the installed home's catalogue and selector (OW-094 D3).
 */
import { readRunConfig } from '../src/home/lib/run-config.mjs';
import { ENV_KEYS } from '../src/home/lib/package-identity.mjs';
import { check } from './doctor-format.mjs';
import { readModelSetCatalogue } from './installed-model-catalogue.mjs';

export async function modelFamilyCheck(host, readCatalogue = readModelSetCatalogue) {
  try {
    const { models } = readRunConfig(host.brandConfigPath);
    const familyRoles = Object.entries(models).filter(([, { family }]) => family);
    // Plan_56 D24 keeps exact pins offline. Family roles share one lookup (OW-094).
    if (!familyRoles.length) return check('modelFamily', 'ok', 'No role uses a model family.');

    const { rows, selectFamilyModel } = await readCatalogue({ env: { [ENV_KEYS.home]: host.brandRoot } });
    let status = 'ok';
    const candidates = familyRoles.map(([role, { family }]) => {
      const label = `${role}: family ${family}`;
      try {
        const { slug } = selectFamilyModel(rows, family);
        return `${label} -> ${slug}`;
      } catch (error) {
        status = 'warn';
        return `${label} -> candidate unavailable (${error?.message ?? String(error)})`;
      }
    });
    return check('modelFamily', status,
      `Family preview. Each candidate is the newest listed model now and is re-resolved on each fresh launch. ${candidates.join(' | ')}`);
  } catch (error) {
    // OW-094 D2 refuses the launch, while the diagnostic keeps reporting the rest of the host.
    return check('modelFamily', 'warn', error?.message ?? String(error));
  }
}
