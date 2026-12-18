/** Keeps dispatch and help for both report actions together. */
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';
import { reportExport } from './report-export.mjs';
import { reportReconstruct } from './report-reconstruct.mjs';

const prefix = `${CLI_NAMES[0]} report`;
const actions = {
  export: {
    summary: 'Export an attested report from codex-arbiter, codex-scout, codex-advisor (advise), or codex-review',
    usage: [`${prefix} export <run> <path>`],
  },
  reconstruct: {
    summary: 'Reconstruct an unattested report from an OK scout, advisor (advise), or review answer',
    usage: [`${prefix} reconstruct <absolute run folder> <path>`],
  },
};

export const REPORT_HELP = {
  summary: 'Export or reconstruct a Markdown report in the recorded repository',
  usage: Object.values(actions).flatMap(({ usage }) => usage),
  actions,
};

const dispatch = { export: reportExport, reconstruct: reportReconstruct };

export async function handleReport(argv, io) {
  const [action, run, destination] = argv;
  const known = Object.hasOwn(dispatch, action);
  if (!known || argv.length !== 3) {
    io.error(`Usage: ${(known ? actions[action].usage : REPORT_HELP.usage).join('\n       ')}`);
    return 2;
  }

  const result = await dispatch[action]({ run, destination });
  if (result.exitCode === 0) io.log(result.output);
  else io.error(result.output);
  return result.exitCode;
}
