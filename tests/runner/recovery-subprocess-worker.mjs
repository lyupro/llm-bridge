/** D27 bootstrap installed at the worker entry in the disposable home. */
import path from 'node:path';
import { writeRunJsonAtomic } from './atomic-json.mjs';
import { installRunnerCrashBoundary } from './run-codex-launcher.mjs';
import { decideAttemptMarker } from './runner/run-attempt-close.mjs';
import { setWorkerDir } from './runner/run-context.mjs';
import { worker, WORKER_DEPS } from './runner/worker.mjs';

export async function runWorker({ injectEligibility }) {
  const [mode, parentDir] = process.argv.slice(2);
  if (mode !== '--worker' || !path.isAbsolute(parentDir)) {
    throw new Error('Expected the launcher to pass --worker and an absolute run directory');
  }
  process.once('exit', (code) => {
    writeRunJsonAtomic(path.join(parentDir, 'fixture-worker-exit.json'), {
      pid: process.pid, code,
    });
  });
  setWorkerDir(parentDir);
  installRunnerCrashBoundary(true);
  if (!injectEligibility) return worker(parentDir);

  // D27 exercises the path after eligibility. The parent uses exactly one of these collectors.
  const marked = decideAttemptMarker(parentDir).marker === 'marked';
  const collector = marked ? 'publishVerdict' : 'collect';
  let firstVerdict = true;
  return worker(parentDir, {
    ...WORKER_DEPS,
    async [collector](...args) {
      const verdict = await WORKER_DEPS[collector](...args);
      if (firstVerdict && verdict.meta.status === 'FAIL') {
        verdict.meta.continuation_eligibility.automatic.allowed = true;
      }
      firstVerdict = false;
      return verdict;
    },
  });
}
