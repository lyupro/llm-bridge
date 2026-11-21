/**
 * Supplies the model commands with catalogue rows from the installed home's reader (OW-094 D3).
 * The guidance skew fixed in 0.8.3 (OW-097 D8) showed how package code could disagree with the home.
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveBrandHome } from '../src/home/lib/brand-home.mjs';

const MODULE_FILE = 'lib/model-catalogue.mjs';

export class InstalledModelCatalogueError extends Error {}

async function isUninstalled(lib) {
  try {
    return !(await stat(lib)).isDirectory();
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR';
  }
}

export async function loadInstalledModelCatalogue({ homedir, env } = {}) {
  const { root } = resolveBrandHome({ homedir, env });
  const unavailable = (name, action) => new InstalledModelCatalogueError(
    `Installed model preview is unavailable in ${root}. Missing or incompatible ${name}. Run llm-bridge ${action}.`,
  );
  let catalogue;
  try {
    catalogue = await import(pathToFileURL(path.join(root, MODULE_FILE)).href);
  } catch {
    const action = await isUninstalled(path.join(root, 'lib')) ? 'install' : 'update';
    throw unavailable(MODULE_FILE, action);
  }

  const { fetchCatalogue, parseCatalogue, readLiveCatalogue } = catalogue;
  if (typeof fetchCatalogue !== 'function') throw unavailable('fetchCatalogue', 'update');
  if (typeof parseCatalogue !== 'function') throw unavailable('parseCatalogue', 'update');
  if (typeof readLiveCatalogue !== 'function') throw unavailable('readLiveCatalogue', 'update');
  return { fetchCatalogue, parseCatalogue, readLiveCatalogue };
}

export async function readModelCatalogue(options) {
  const { catalogue, fetchCatalogue: injectedFetch } = options;
  if (catalogue !== undefined) return catalogue;
  if (injectedFetch != null) {
    // Only tests inject raw Codex output without an installed home. Production passes no
    // transport, so the default path never imports the package copy.
    const { parseCatalogue } = await import('../src/home/lib/model-catalogue.mjs');
    return parseCatalogue(await injectedFetch());
  }
  const { readLiveCatalogue } = await loadInstalledModelCatalogue(options);
  return readLiveCatalogue();
}
