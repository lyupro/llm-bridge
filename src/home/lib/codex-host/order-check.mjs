/** Shares the launcher's read-only order checks with the Codex hook for Plan_85 A2c1c3. */
import path from 'node:path';
import { evaluateOrder } from '../order-evaluation.mjs';
import { inspectAttachTarget } from '../runner/attach-target.mjs';
import { prepareLaunch } from '../runner/prepare-launch.mjs';
import { readRunEnvDecision } from '../runner/run-env.mjs';
import { runsRootResolution } from '../runner/runs-root.mjs';

// The hook renders a permission decision from these fields and has no CLI exit code.
function hookRefusal(text, action) {
  const refusal = { text, action };
  return { refusal };
}

function attachAt(target) {
  const result = inspectAttachTarget(target);
  switch (result.kind) {
    case 'miss':
    case 'no-run':
      return null;
    case 'refusal':
      return result.refusal;
    case 'target': {
      const run = path.join(target.runsRoot, result.entry.run);
      return {
        text: `An existing run already answers this order: ${run}\n`
          + 'The Codex hook never waits for or replays a run.\n'
          + `Read the run with llm-bridge read "${run}".`,
        action: 'run-in-progress',
      };
    }
    default:
      throw new Error(`Unknown attach target kind: ${result.kind}`);
  }
}

export async function checkCodexOrder({ agent, taskFile, cwd, now, platform, env, homedir }) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    return hookRefusal('Codex PreToolUse requires an absolute cwd.', 'runner-fault');
  }

  const evaluation = evaluateOrder({ agent, taskFilePath: taskFile });
  // A null action preserves the action row already rendered by evaluateOrder.
  if (!evaluation.ok) return hookRefusal(evaluation.text, null);
  if (evaluation.taskDocumentError) {
    return hookRefusal(evaluation.taskDocumentError.message, 'usage');
  }

  const { refusal, runEnv, cleanEnv, recoveryBrake } = readRunEnvDecision();
  if (refusal) return hookRefusal(refusal.text, refusal.action);

  const resolution = runsRootResolution({ env, homedir });
  const prepared = await prepareLaunch({
    opts: { agent, 'task-file': taskFile }, document: evaluation, cwd, runEnv, isolationFlags: cleanEnv,
    resolution, now, platform, recoveryBrake, attachAt,
  });
  return prepared.refusal ? hookRefusal(prepared.refusal.text, prepared.refusal.action) : { prepared };
}
