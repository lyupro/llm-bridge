/** Renders the public contract of llm-bridge run from its installed owners so help describes the version that runs (OW-098 D3). */
import { CLI_NAMES } from '../cli-names.mjs';
import { AGENTS, RUNNER_VERSION } from '../write-meta.mjs';
import { EXIT, EXIT_SUMMARIES } from './exit-codes.mjs';
import { RUN_FLAGS, TASK_FILE_FLAG } from './run-flags.mjs';

export function renderRunContract() {
  const command = `${CLI_NAMES[0]} run`;
  const usage = RUN_FLAGS.map((flag) => {
    const option = `--${flag.name}`;
    if (flag.boolean) return `[${option}]`;
    if (flag === TASK_FILE_FLAG) return `${option} "<absolute-path>"`;
    return `${option} <${flag.name}>`;
  });
  const flagWidth = Math.max(...RUN_FLAGS.map(({ name }) => name.length));
  const flags = RUN_FLAGS.map(({ name, summary }) => `  --${name.padEnd(flagWidth)}  ${summary}`);
  const exitEntries = Object.entries(EXIT).sort(([, left], [, right]) => left - right);
  const exitCodeWidth = Math.max(...exitEntries.map(([, code]) => String(code).length));
  const exitNameWidth = Math.max(...exitEntries.map(([name]) => name.length));
  const exitCodes = exitEntries.map(([name, code]) => (
    `  ${String(code).padEnd(exitCodeWidth)}  ${name.padEnd(exitNameWidth)}  ${EXIT_SUMMARIES[name]}`
  ));

  return [
    `${command} ${RUNNER_VERSION}`,
    `Usage: ${command} ${usage.join(' ')}`,
    '',
    'Flags:',
    ...flags,
    '',
    `Agent types: ${Object.keys(AGENTS).join(', ')}`,
    '',
    'Exit codes:',
    ...exitCodes,
  ].join('\n');
}
