/** Loads one module from the installed home and directs the operator to update on failure because package commands must never fall back to their own copy (OW-098 D3, D4). */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveBrandHome } from '../src/home/lib/brand-home.mjs';

export async function loadHomeModule({ command, what, relativePath, validate, homeRoot }) {
  const root = homeRoot ?? resolveBrandHome().root;
  try {
    const entry = path.join(root, relativePath);
    const loaded = await import(pathToFileURL(entry).href);
    return { value: validate(loaded), root };
  } catch (error) {
    const reason = String(error?.message ?? error);
    return {
      error: `llm-bridge ${command}: cannot load ${what} in ${root}. ${reason}. Run llm-bridge update.`
        .replace(/[\r\n\u2028\u2029]+/g, ' '),
    };
  }
}
