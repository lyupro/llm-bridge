/** Gives the registry runs help without loading run-store code (OW-139 D1). */
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';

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
