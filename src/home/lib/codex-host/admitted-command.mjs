// Validate the wrapper path shared by the shell command and its exec-policy rule (Plan_85 D23).
import { decodeLaunchAdmissionCapability } from '../launch-admission-format.mjs';

export function wrapperPathProblem(p) {
  if (typeof p !== 'string') return 'not-string';
  if (p.length === 0) return 'empty';
  if (p.length > 1024) return 'too-long';
  if (p.includes('\\')) return 'backslash';

  const root = p.match(/^(?:\/|[A-Za-z]:\/)/);
  if (!root) return 'relative';

  const tail = p.slice(root[0].length);
  if (/[^A-Za-z0-9._/-]/.test(tail)) return 'unsafe-character';

  const components = tail.split('/');
  if (components.includes('')) return 'empty-component';
  if (components.some(component => component === '.' || component === '..')) return 'dot-component';
  return null;
}

function requireWrapperPath(p) {
  const problem = wrapperPathProblem(p);
  if (problem !== null) throw new TypeError(`Invalid wrapper path: ${problem}`);
}

export function renderAdmittedCommand(p, capability) {
  requireWrapperPath(p);
  try {
    decodeLaunchAdmissionCapability(capability);
  } catch (cause) {
    throw new TypeError('Malformed launch admission capability', { cause });
  }
  return `${p} run-admitted ${capability}`;
}

export function renderAllowRule(p) {
  requireWrapperPath(p);
  return `prefix_rule(
    pattern = ["${p}", "run-admitted"],
    decision = "allow",
    justification = "llm-bridge: run a launch the bridge's Codex hook admitted with a one-time capability (Plan_85 D23).",
)
`;
}
