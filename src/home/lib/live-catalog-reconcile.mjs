/** Selects catalog locators with durable terminal proof under OW-116 D3. */
import path from 'node:path';
import { RUN_ID_SOURCE } from './meta/run-attempt-id.mjs';

const TERMINAL_STATES = new Set(['finished', 'failed', 'aborted_pre_start', 'abandoned']);

export function terminalLocators(root, validated, { readAttemptId, readStatus }) {
  if (typeof readAttemptId !== 'function' || typeof readStatus !== 'function') {
    throw new TypeError('Catalog reconciliation requires an attempt ID reader and a status reader');
  }
  const locators = [];
  for (const { locator, registrationIdentity } of validated.entries ?? []) {
    if (registrationIdentity == null) continue;

    const [projectName, runName] = locator.split('/');
    const runDir = path.join(root, locator);
    try {
      // The ID reader also verifies that the run folder exists and is a directory.
      const { runId, source } = readAttemptId({ runDir, names: { projectName, runName } });
      if (source !== RUN_ID_SOURCE.RECORDED || runId !== registrationIdentity) continue;
      const status = readStatus(path.join(runDir, 'status.json'));
      if (TERMINAL_STATES.has(status?.state)) locators.push(locator);
    } catch {
      // OW-116 D3 keeps entries when either record cannot be read.
    }
  }
  return locators;
}
