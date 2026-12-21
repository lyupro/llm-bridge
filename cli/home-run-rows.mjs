/** Loads the installed home's run-row judge because OW-098 D4 makes it the authority for run rows. */
import { loadHomeModule } from './home-module.mjs';

// A protocol bump requires a coordinated change in the package and the installed home.
const EXPECTED_RUN_ROWS_PROTOCOL = 2;
// OW-098 D35 requires the published prefix and lets the installed home append keys.
const REQUIRED_RUN_ROW_KEYS = [
  'run', 'path', 'agent', 'verdict', 'tokens', 'size', 'live', 'order_id', 'phase',
  'schema', 'runId', 'orderId', 'lifecycle', 'outcome', 'outcomeReason', 'endCause', 'repositoryIdentity',
];

function validateRunRows(module, requirePruneSnapshot) {
  const {
    RUN_ROWS_PROTOCOL, projectRunRows, RUN_ROW_KEYS, RUN_ROWS_ORDER_FILTER, projectOrderRunRows,
    RUN_ROWS_PRUNE_SNAPSHOT, createPruneSnapshot,
  } = module;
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
  if (REQUIRED_RUN_ROW_KEYS.some((key, index) => RUN_ROW_KEYS[index] !== key)) {
    throw new Error('RUN_ROW_KEYS must start with the required keys in order');
  }
  const hasPruneSnapshot = RUN_ROWS_PRUNE_SNAPSHOT === 1 && typeof createPruneSnapshot === 'function';
  if (requirePruneSnapshot && !hasPruneSnapshot) {
    throw new Error('The run-row judge lacks the prune snapshot capability');
  }
  return {
    projectRunRows,
    RUN_ROW_KEYS,
    projectOrderRunRows: RUN_ROWS_ORDER_FILTER === 1 && typeof projectOrderRunRows === 'function'
      ? projectOrderRunRows
      : null,
    createPruneSnapshot: hasPruneSnapshot ? createPruneSnapshot : null,
  };
}

export async function loadHomeRunRows(command, options = {}) {
  const result = await loadHomeModule({
    command,
    what: 'the run-row judge',
    relativePath: 'lib/meta/run-rows.mjs',
    validate: (module) => validateRunRows(module, command === 'prune'),
    homeRoot: options.homeRoot,
  });
  if ('error' in result) return result;
  return { judge: result.value, root: result.root };
}
