/** Renders the public contract of llm-bridge run from its installed owners so help describes the version that runs (OW-098 D3). */
import { CLI_NAMES } from '../cli-names.mjs';
import { RUN_ROW_KEYS } from '../meta/run-rows.mjs';
import { orderInputName } from '../order-schema.mjs';
import { attachLine, repeatHintLine, runLine, savedReplyNotice, startedLine } from '../run-receipts.mjs';
import { AGENTS, RUNNER_VERSION } from '../write-meta.mjs';
import { EXIT, EXIT_SUMMARIES } from './exit-codes.mjs';
import { CALL_ONLY_EXIT_NAMES, isRecordedStatus } from './recorded-statuses.mjs';
import { NO_WAIT_FLAG, RUN_FLAGS, TASK_FILE_FLAG } from './run-flags.mjs';

export function renderRunContract({ version = true } = {}) {
  const command = `${CLI_NAMES[0]} run`;
  const orderIdKey = RUN_ROW_KEYS[7];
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
  const exitNames = Object.fromEntries(exitEntries.map(([name, code]) => [code, name]));
  const recordedStatuses = [];
  const callOutcomes = [];
  // OW-098 D5 takes the split from the recorded-status owner so call outcomes cannot become documented verdicts.
  for (const [name] of exitEntries) {
    if (isRecordedStatus(name)) {
      recordedStatuses.push(name);
    } else if (CALL_ONLY_EXIT_NAMES.includes(name)) {
      callOutcomes.push(name);
    } else {
      throw new Error(`Unclassified exit name: ${name}`);
    }
  }

  return [
    ...(version ? [`${command} ${RUNNER_VERSION}`] : []),
    `Usage: ${command} ${usage.join(' ')}`,
    '',
    'Flags:',
    ...flags,
    '',
    `Agent types: ${Object.keys(AGENTS).join(', ')}`,
    '',
    'Exit codes:',
    ...exitCodes,
    '',
    'First call and repeat:',
    `  Exit ${EXIT.OK} on a first call confirms launch only. The run records its outcome.`,
    '  Repeating the identical call attaches to the same run, waits for it to finish, and exits with the code for the recorded outcome.',
    `  With --${NO_WAIT_FLAG.name}, a run still in progress or no run for the order id causes the call to print a notice and exit immediately with ${exitNames[EXIT.PENDING]} without starting a run.`,
    '  A repeat never starts a second run.',
    '',
    'Receipts:',
    '  Read these receipt and notice lines from stdout:',
    // OW-098 D6 uses the run receipts owner here. tests/runner/receipt-stdout-golden.test.mjs pins the bytes.
    `  ${runLine('<run-dir>', '<order-id>', '<run-id>')}`,
    `  ${startedLine({ agent: '<agent>', slug: '<slug>', orderId: '<order-id>', workerPid: '<worker-pid>' })}`,
    `  ${repeatHintLine(orderInputName('order id'))}`,
    `  ${attachLine('<run-dir>', '<order-id>', '<started>', '<run-id>')}`,
    `  ${savedReplyNotice('<started>')}`,
    '  The run-id field is printed only for an attempt with a recorded ID, always appears last, and supplies the <runId> accepted by llm-bridge runs show <project> <runId> --json.',
    '',
    'Recorded statuses:',
    `  ${recordedStatuses.join(', ')}`,
    `  ${callOutcomes.join(', ')} are call outcomes and are never recorded statuses.`,
    '',
    `${exitNames[EXIT.LIMIT]}:`,
    `  ${exitNames[EXIT.LIMIT]} is reported only after Codex reports a quota failure. It is never predicted.`,
    `  ${exitNames[EXIT.LIMIT]} is distinct from ${exitNames[EXIT.CAPACITY]}.`,
    `  After ${exitNames[EXIT.LIMIT]}, hand the work on without repeating the call.`,
    `  After ${exitNames[EXIT.LIMIT]} or ${exitNames[EXIT.UNAVAILABLE]}, no ${orderInputName('continue')}, ` +
      `${orderInputName('retry')} or ${orderInputName('resume')} under that order id is admitted.`,
    `  Once quota or access returns, the orchestrator may commission a new order id with one ${orderInputName('continue')} ` +
      'naming the last run and the identical task; an advisor starts that order at scope.',
    '',
    'Run rows:',
    `  ${CLI_NAMES[0]} projects --json uses these keys in each run row, in order:`,
    `  ${RUN_ROW_KEYS.join(', ')}`,
    '  Keys are only ever added.',
    `  ${CLI_NAMES[0]} projects <project> --json --order <id> returns rows whose ${orderIdKey}`,
    '  equals <id> exactly (case-sensitive, after trimming whitespace from <id>), plus every row',
    `  whose ${orderIdKey} is null, in folder-name order. It never picks a latest run.`,
    '  For a sealed attempt, the order comes from the stored record that runs show prints.',
    `  A row with ${orderIdKey} null is a run folder whose order could not be read or a sealed`,
    '  attempt recorded without an order.',
    '  Stop and inspect that folder before acting on the order.',
    `  [] means every run folder of the project was listed and each had a readable ${orderIdKey}`,
    '  different from <id>.',
    '  Exit 1 (unknown project, a project folder that cannot be listed, or an installed home',
    '  without the filter) prints no rows. Never read it as [].',
    '',
    'Parallel calls:',
    '  Read-only runs may run alongside each other and alongside one writing run.',
    '  Each working tree allows one writing run at a time.',
  ].join('\n');
}
