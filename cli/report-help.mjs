/** Gives the registry report help without loading report implementations (OW-139 D1). */
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';

const prefix = `${CLI_NAMES[0]} report`;
const actions = {
  export: {
    summary: 'Export an attested report from codex-arbiter, codex-scout, codex-advisor (advise), or codex-review, with attested arbiter probes when present',
    usage: [`${prefix} export <run> <path>`],
  },
  reconstruct: {
    summary: 'Reconstruct an unattested report from an OK scout, advisor (advise), or review answer',
    usage: [`${prefix} reconstruct <absolute run folder> <path>`],
  },
  essence: {
    summary: 'Read the decision and key evidence from one recorded run',
    usage: [`${prefix} essence <absolute run folder>`],
  },
};

export const REPORT_HELP = {
  summary: 'Read a recorded decision or publish a Markdown report in the recorded repository',
  usage: Object.values(actions).flatMap(({ usage }) => usage),
  actions,
};
