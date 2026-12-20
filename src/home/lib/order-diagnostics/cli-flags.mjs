/** Plan_79 D4: owns diagnostics for the command-line flags the dispatcher passes to the runner. */
import { CLI_NAMES } from '../cli-names.mjs';
import { AGENT_FLAG, NO_WAIT_FLAG, RUN_FLAGS, TASK_FILE_FLAG } from '../runner/run-flags.mjs';

const runFlagSpellings = RUN_FLAGS.map(({ name }) => `--${name}`);
const runFlagList = [runFlagSpellings.slice(0, -1).join(', '), runFlagSpellings.at(-1)]
  .filter(Boolean).join(' and ');

export const DIAGNOSTICS = Object.freeze({
  'no-wait-grant-conflict': Object.freeze({
    data: Object.freeze(['grant']),
    category: 'cli-flags',
    message: ({ grant }) =>
      `--${NO_WAIT_FLAG.name} cannot be combined with a ${grant} grant: ` +
      'checking an existing run must never authorize a new one.',
  }),
  'task-file-required': Object.freeze({
    data: Object.freeze([]),
    category: 'cli-flags',
    message: () => `--${TASK_FILE_FLAG.name} is required. Save the task to a file and pass its absolute path with --${TASK_FILE_FLAG.name}.`,
  }),
  'unexpected-argument': Object.freeze({
    data: Object.freeze(['value']),
    category: 'cli-flags',
    message: ({ value }) => `unexpected argument: ${value}`,
  }),
  'unknown-flag': Object.freeze({
    data: Object.freeze(['name']),
    category: 'cli-flags',
    message: ({ name, help }) =>
      `unknown flag --${name}: ${CLI_NAMES[0]} run takes only ${runFlagList}; ` +
      'the order belongs in the task-file header' + (help ? `\n${help}` : ''),
  }),
  'boolean-flag-value': Object.freeze({
    data: Object.freeze(['name', 'value']),
    category: 'cli-flags',
    message: ({ name, value }) =>
      `--${name} takes no value, or one of 1/true/yes/0/false/no; got ${JSON.stringify(value)}. ` +
      'A placeholder left in from the prompt template is not consent.',
  }),
  'missing-flag-value': Object.freeze({
    data: Object.freeze(['key']),
    category: 'cli-flags',
    message: ({ key }) => `missing value for ${key}`,
  }),
  'flag-shell-safety': Object.freeze({
    data: Object.freeze(['name', 'sequence']),
    category: 'cli-flags',
    message: ({ name, sequence }) =>
      `--${name} contains forbidden shell sequence ${JSON.stringify(sequence)}; ` +
      'put free text in the task file and pass only a short command-line value.',
  }),
  'agent-required': Object.freeze({
    data: Object.freeze([]),
    category: 'cli-flags',
    message: () => `--${AGENT_FLAG.name} is required`,
  }),
  'agent-known': Object.freeze({
    data: Object.freeze(['agent']),
    category: 'cli-flags',
    message: ({ agent }) => `unknown --${AGENT_FLAG.name} ${agent}`,
  }),
});
