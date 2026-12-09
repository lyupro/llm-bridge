/** Authorizes Git evidence requests against the verified launch grant defined by Plan_85 D31. */
import fs from 'node:fs';
import path from 'node:path';
import { resolveBinding } from './git-binding.mjs';
import { gitEvidence } from './git-evidence.mjs';
import { launchRetirementMarked } from './git-read-retire-marker.mjs';

function cwdBelongsToSuperproject(cwd, superproject) {
  try {
    const root = fs.realpathSync.native(superproject);
    const relative = path.relative(root, fs.realpathSync.native(cwd));
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

export function gitRead({
  stateDir, token, expectedHomeId, now, cwd, operation, operands = {}, limits,
  resolve = resolveBinding, evidence = gitEvidence,
}) {
  const binding = resolve({ stateDir, token, expectedHomeId, now });
  if (!binding.ok) return { ok: false, outcome: 'git-evidence-unavailable', operation, reason: binding.reason };

  const { record, launchId, digest } = binding;
  const { superproject, grant, protocolVersion } = record;
  // D31 lets the evidence consumer match the result to the launch that authorized it.
  const receipt = { launchId, digest, protocolVersion };
  const refuse = (reason) => ({ ok: false, outcome: 'git-evidence-unavailable', operation, reason, receipt });

  if (!cwdBelongsToSuperproject(cwd, superproject)) return refuse('cwd-outside-binding');
  if (!grant.operations.includes(operation)) return refuse('operation-not-granted');

  const callerOperand = operation === 'show' ? 'commit' : operation === 'log' ? 'count' : undefined;
  if (!operands || typeof operands !== 'object' || Array.isArray(operands)
      || Reflect.ownKeys(operands).some((key) => key !== 'paths' && key !== callerOperand)) {
    return refuse('bad-operand');
  }
  const authorized = {};
  if (callerOperand && Object.hasOwn(operands, callerOperand)) authorized[callerOperand] = operands[callerOperand];

  const { target, history, paths } = grant;
  // D31 pins historical targets at admission, while the handler checks Git operand validity.
  switch (operation) {
    case 'diff-base':
      if (target.kind !== 'base') return refuse('target-not-granted');
      authorized.base = target.commit;
      break;
    case 'status':
    case 'diff-head':
      if (target.kind !== 'uncommitted') return refuse('target-not-granted');
      break;
    case 'show':
      if (target.kind !== 'none' && (target.kind !== 'commit' || authorized.commit !== target.commit)) {
        return refuse('target-not-granted');
      }
      break;
    case 'log':
      if (history === null || (typeof authorized.count === 'number' && authorized.count > history.maxCount)) {
        return refuse('target-not-granted');
      }
      break;
  }

  if (Object.hasOwn(operands, 'paths')) authorized.paths = operands.paths;
  // D35 lets requests finish once they pass this last check before Git.
  if (launchRetirementMarked({ stateDir, launchId })) return refuse('retired-binding');
  const result = evidence({ repo: superproject, paths, operation, operands: authorized, limits });
  if (!result.ok) return refuse(result.reason);
  return { ok: true, operation, output: result.output, receipt };
}
