/** Rechecks only the run folders covered by a confirmed prune action. */
import fs from 'node:fs';
import path from 'node:path';

function projectTargets(action) {
  const expected = new Set(action.runs);
  const entries = fs.readdirSync(action.path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory());
  if (entries.length !== expected.size || entries.some(({ name }) => !expected.has(name))) return null;
  return entries.map(({ name }) => path.join(action.path, name));
}

export function recheckError(action, snapshot) {
  const refusal = action.kind === 'run'
    ? 'run may still be alive or could not be re-checked; nothing deleted'
    : 'project has a run that may still be alive or could not be re-checked; nothing deleted';
  try {
    const dirs = action.kind === 'run' ? [action.path] : projectTargets(action);
    if (!dirs) return refusal;
    for (const dir of dirs) {
      const decision = snapshot.recheckRun(dir);
      if (action.strategy === 'gentle' && decision?.unreadable === true) {
        return 'attempt became protected (run record unreadable); nothing deleted';
      }
      if (decision?.keep !== false) return refusal;
    }
    return null;
  } catch {
    return refusal;
  }
}
