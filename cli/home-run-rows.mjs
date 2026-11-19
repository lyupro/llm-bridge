/** Loads the installed home's run-row judge because OW-098 D4 makes it the authority for run rows. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveBrandHome } from '../src/home/lib/brand-home.mjs';

// A protocol bump requires a coordinated change in the package and the installed home.
const EXPECTED_RUN_ROWS_PROTOCOL = 1;

export async function loadHomeRunRows(command, options = {}) {
  const root = options.homeRoot ?? resolveBrandHome().root;
  try {
    const entry = path.join(root, 'lib', 'meta', 'run-rows.mjs');
    const { RUN_ROWS_PROTOCOL, projectRunRows, RUN_ROW_KEYS } = await import(pathToFileURL(entry).href);
    if (RUN_ROWS_PROTOCOL !== EXPECTED_RUN_ROWS_PROTOCOL) {
      throw new Error(`RUN_ROWS_PROTOCOL must be ${EXPECTED_RUN_ROWS_PROTOCOL}`);
    }
    if (typeof projectRunRows !== 'function') {
      throw new Error('projectRunRows is not a function');
    }
    if (!Array.isArray(RUN_ROW_KEYS) || RUN_ROW_KEYS.length === 0
        || [...RUN_ROW_KEYS].some((key) => typeof key !== 'string')) {
      throw new Error('RUN_ROW_KEYS must be a non-empty array of strings');
    }
    return { judge: { projectRunRows, RUN_ROW_KEYS }, root };
  } catch (error) {
    const reason = String(error?.message ?? error);
    return {
      error: `llm-bridge ${command}: cannot load the run-row judge in ${root}. ${reason}. Run llm-bridge update.`
        .replace(/[\r\n\u2028\u2029]+/g, ' '),
    };
  }
}
