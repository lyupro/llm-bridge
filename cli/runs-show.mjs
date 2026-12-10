/** Implements OW-098 D34 by printing the exact settlement bytes validated by the installed home under D4. */
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';
import { runsRoot } from '../src/home/lib/runner/runs-root.mjs';
import { loadHomeModule } from './home-module.mjs';
import { projectDirectory } from './runs-inventory.mjs';

const CLI_NAME = CLI_NAMES[0];
const SHOW_USAGE = `${CLI_NAME} runs show <project> <runId> --json`;
const MOVE_USAGE = `${CLI_NAME} runs move [--dry-run]`;

export const RUNS_HELP = {
  summary: "Show one attempt's final record or move stored runs",
  usage: [SHOW_USAGE, MOVE_USAGE],
  actions: {
    show: {
      summary: 'Print the sealed JSON record for one run attempt',
      usage: [SHOW_USAGE],
    },
    move: {
      summary: 'Move run records into the package home (Plan_77)',
      usage: [MOVE_USAGE],
    },
  },
};

function parseArgs(argv) {
  const positional = [];
  let json = false;
  for (const arg of argv) {
    if (arg === '--json' && !json) {
      json = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown runs show option "${arg}"`);
    } else {
      positional.push(arg);
    }
  }
  if (!json || positional.length !== 2 || positional.some((arg) => !arg.trim())) {
    throw new Error(`Usage: ${SHOW_USAGE}`);
  }
  return positional;
}

function validateLookup({ RUN_SETTLEMENT_LOOKUP_PROTOCOL, findRunSettlement }) {
  if (RUN_SETTLEMENT_LOOKUP_PROTOCOL !== 1) {
    throw new Error('RUN_SETTLEMENT_LOOKUP_PROTOCOL must be 1');
  }
  if (typeof findRunSettlement !== 'function') {
    throw new Error('findRunSettlement is not a function');
  }
  return findRunSettlement;
}

function fail(io, message) {
  io.error(message.replace(/[\r\n\u2028\u2029]+/g, ' '));
  return 1;
}

export async function runsShow(argv, io = console, { homeRoot, runsRootPath } = {}) {
  const [project, runId] = parseArgs(argv);
  const lookup = await loadHomeModule({
    command: 'runs show',
    what: 'the run settlement lookup',
    relativePath: 'lib/runner/run-settlement-lookup.mjs',
    validate: validateLookup,
    homeRoot,
  });
  if (lookup.error) return fail(io, lookup.error);

  const projectDir = projectDirectory(runsRootPath ?? runsRoot(), project);
  const command = `${CLI_NAME} runs show`;
  if (projectDir === null) return fail(io, `${command}: unknown project "${project}"`);

  const result = lookup.value(projectDir, runId);
  const attempt = `${command}: project "${project}", runId "${runId}"`;
  switch (result.outcome) {
    case 'found':
      (io.stdout ?? process.stdout).write(result.bytes);
      return 0;
    case 'not_found':
      return fail(io, `${attempt} was not found`);
    case 'ambiguous':
      return fail(io, `${attempt} is ambiguous. Matching folders: ${result.dirs.join(', ')}`);
    case 'not_sealed':
      return fail(io, `${attempt} is not yet sealed`);
    case 'invalid':
      return fail(io, `${attempt} has an invalid record: ${result.message}`);
    default:
      throw new Error(`${attempt} returned an unknown lookup outcome "${result.outcome}"`);
  }
}
