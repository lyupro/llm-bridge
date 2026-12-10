/** Loads the installed home's run-row judge because OW-098 D4 makes it the authority for run rows. */
import { loadHomeModule } from './home-module.mjs';

// A protocol bump requires a coordinated change in the package and the installed home.
const EXPECTED_RUN_ROWS_PROTOCOL = 1;

function validateRunRows({ RUN_ROWS_PROTOCOL, projectRunRows, RUN_ROW_KEYS, RUN_ROWS_ORDER_FILTER, projectOrderRunRows }) {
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
  return {
    projectRunRows,
    RUN_ROW_KEYS,
    projectOrderRunRows: RUN_ROWS_ORDER_FILTER === 1 && typeof projectOrderRunRows === 'function'
      ? projectOrderRunRows
      : null,
  };
}

export async function loadHomeRunRows(command, options = {}) {
  const result = await loadHomeModule({
    command,
    what: 'the run-row judge',
    relativePath: 'lib/meta/run-rows.mjs',
    validate: validateRunRows,
    homeRoot: options.homeRoot,
  });
  if ('error' in result) return result;
  return { judge: result.value, root: result.root };
}
