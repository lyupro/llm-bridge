/** Dispatches the report actions using their shared usage on errors. */
import { REPORT_HELP } from './report-help.mjs';
import { reportExport } from './report-export.mjs';
import { reportReconstruct } from './report-reconstruct.mjs';

export { REPORT_HELP };

const dispatch = { export: reportExport, reconstruct: reportReconstruct };

export async function handleReport(argv, io) {
  const [action, run, destination] = argv;
  const known = Object.hasOwn(dispatch, action);
  if (!known || argv.length !== 3) {
    io.error(`Usage: ${(known ? REPORT_HELP.actions[action].usage : REPORT_HELP.usage).join('\n       ')}`);
    return 2;
  }

  const result = await dispatch[action]({ run, destination });
  if (result.exitCode === 0) io.log(result.output);
  else io.error(result.output);
  return result.exitCode;
}
