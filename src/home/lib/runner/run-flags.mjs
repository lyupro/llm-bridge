/** Owns the run flag names and properties so help text does not become a fourth copy of the definitions in args.mjs (OW-098 D1). */
export const AGENT_FLAG = Object.freeze({
  name: 'agent',
  boolean: false,
  shellChecked: true,
  summary: 'Select the agent type to run.',
});

export const TASK_FILE_FLAG = Object.freeze({
  name: 'task-file',
  boolean: false,
  shellChecked: true,
  summary: 'Provide the absolute path to the task file written by the orchestrator.',
});

export const NO_WAIT_FLAG = Object.freeze({
  name: 'no-wait',
  boolean: true,
  shellChecked: false,
  summary: 'Return right after the launch receipt instead of waiting for the verdict.',
});

export const RUN_FLAGS = Object.freeze([AGENT_FLAG, TASK_FILE_FLAG, NO_WAIT_FLAG]);
