/** Dispatches the report actions using their shared usage on errors. */
import { REPORT_HELP } from './report-help.mjs';

export { REPORT_HELP };

const dispatch = {
  export: async (args) => (await import('./report-export.mjs')).reportExport(args),
  reconstruct: async (args) => (await import('./report-reconstruct.mjs')).reportReconstruct(args),
  essence: async (args) => (await import('./report-essence.mjs')).reportEssence(args),
};

export async function handleReport(argv, io) {
  const [action, run, destination] = argv;
  const known = Object.hasOwn(dispatch, action);
  if (!known || argv.length !== (action === 'essence' ? 2 : 3)) {
    io.error(`Usage: ${(known ? REPORT_HELP.actions[action].usage : REPORT_HELP.usage).join('\n       ')}`);
    return 2;
  }

  const result = await dispatch[action]({ run, destination });
  if (result.exitCode === 0) io.log(result.output);
  else io.error(result.output);
  return result.exitCode;
}
