/** Classifies bridge executables in Codex shell command strings. */
import { CLI_NAMES } from '../cli-names.mjs';

const UNRELATED = Object.freeze({ kind: 'unrelated' });
const WRAPPERS = new Set(['node', 'npx', 'env', 'cmd', 'powershell', 'pwsh', 'bash', 'sh', 'start', 'call']);
const OPERATORS = new Map([
  [';', 'compound'], ['&&', 'compound'], ['||', 'compound'], ['|', 'compound'],
  ['(', 'compound'], [')', 'compound'], ['{', 'compound'], ['}', 'compound'],
  ['\r', 'compound'], ['\n', 'compound'], ['\r\n', 'compound'],
  ['$(', 'expansion'], ['`', 'expansion'],
  ['<', 'redirection'], ['>', 'redirection'], ['<<', 'redirection'], ['>>', 'redirection'],
  ['<&', 'redirection'], ['>&', 'redirection'],
  ['&', 'ampersand'],
]);
const GROUP_END = new Map([['(', ')'], ['$(', ')'], ['{', '}']]);

const ASSIGNMENT = /^[a-z_][a-z0-9_]*=/i;
const BRACED_VARIABLE = /^\$\{[a-z_][a-z0-9_]*\}/i;
const ABSOLUTE_PATH = /^(?:\/|[a-z]:[\\/])/i;
const WINDOWS_PATH_PREFIX = /^(?:[a-z]:|\.{1,2}|\\)\\/i;
const BASENAME_SEPARATOR = /[/\\]/;
const WINDOWS_SUFFIX = /\.(?:cmd|ps1|exe)$/i;

function bridgeOther(reason) {
  return Object.freeze({ kind: 'bridge-other', reason });
}

function operatorAt(command, index) {
  const pair = command.slice(index, index + 2);
  return OPERATORS.has(pair) ? pair : command[index];
}

function readQuote(command, start) {
  const quote = command[start];
  let value = '';
  let expansion = false;
  for (let index = start + 1; index < command.length; index += 1) {
    const char = command[index];
    if (char === quote) return { value, expansion, end: index + 1 };
    if (quote === '"' && char === '\\' && ['"', '\\'].includes(command[index + 1])) {
      value += command[index + 1];
      index += 1;
    } else {
      value += char;
      expansion ||= /[$`\r\n]/.test(char);
    }
  }
  return null;
}

function readWord(command, start) {
  const windowsPath = WINDOWS_PATH_PREFIX.test(command.slice(start, start + 4));
  let index = start;
  let value = '';
  let expansion = false;
  let segments = 0;
  let bare = false;

  while (index < command.length) {
    const char = command[index];
    if (/\s/.test(char) || OPERATORS.has(operatorAt(command, index))) break;

    if (char === "'" || char === '"') {
      const quoted = readQuote(command, index);
      if (!quoted) return null;
      value += quoted.value;
      expansion ||= quoted.expansion;
      index = quoted.end;
      segments += 1;
      bare = false;
      continue;
    }

    if (!bare) segments += 1;
    bare = true;
    if (char === '$' && command[index + 1] === '{') {
      const variable = BRACED_VARIABLE.exec(command.slice(index))?.[0];
      if (variable) {
        value += variable;
        expansion = true;
        index += variable.length;
        continue;
      }
    }
    // Keep Windows path separators before ordinary characters while honoring shell escapes.
    const next = command[index + 1];
    const pathSeparator = char === '\\' && windowsPath &&
      (next === undefined || !/[\s'";|&<>(){}$`*?]/.test(next));
    if (char === '\\' && !pathSeparator) {
      if (next === undefined) {
        expansion = true;
      } else {
        index += 1;
        if (next === '\r' || next === '\n') {
          expansion = true;
          if (next === '\r' && command[index + 1] === '\n') index += 1;
        } else {
          value += next;
        }
      }
    } else {
      value += char;
      expansion ||= /[$*?]/.test(char);
    }
    index += 1;
  }

  return {
    kind: 'word', value, expansion, end: index, simple: segments === 1,
    spelling: command.slice(start, index),
  };
}

function tokenize(command) {
  const tokens = [];
  let index = 0;
  while (index < command.length) {
    const operator = operatorAt(command, index);
    const kind = OPERATORS.get(operator);
    if (kind) {
      tokens.push({ kind, operator });
      index += operator.length;
    } else if (/\s/.test(command[index])) {
      index += 1;
    } else if (command[index] === '#') {
      tokens.push({ kind: 'comment' });
      while (index < command.length && !/[\r\n]/.test(command[index])) index += 1;
    } else {
      const word = readWord(command, index);
      if (!word) return null;
      index = word.end;
      const ioNumber = /^\d+$/.test(word.spelling) && OPERATORS.get(operatorAt(command, index)) === 'redirection';
      if (!ioNumber) tokens.push(word);
    }
  }
  return tokens;
}

function basename(value) {
  return value.replace(/^[a-z]:/i, '').split(BASENAME_SEPARATOR).at(-1).toLowerCase();
}

function executableName(value) {
  return basename(value).replace(WINDOWS_SUFFIX, '');
}

function bridgeReferencePattern(names) {
  const alternatives = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`(?:^|[^a-z0-9_.-])(?:${alternatives})(?:\\.(?:cmd|ps1|exe|mjs))?(?=$|[^a-z0-9_.-])`, 'i');
}

function commandStart() {
  return { awaitingExecutable: true, callOperator: false, redirectTarget: false, wrapper: false };
}

function findCalls(tokens, names, bridgeReference) {
  let direct = -1;
  let wrapped = false;
  let compound = false;
  let state = commandStart();
  const groups = [];

  for (const [index, token] of tokens.entries()) {
    if (token.kind === 'comment') continue;
    if (token.kind === 'redirection') {
      state.redirectTarget = true;
      continue;
    }
    if (token.kind === 'ampersand' && state.awaitingExecutable && !state.callOperator && !state.redirectTarget) {
      state.callOperator = true;
      continue;
    }
    if (token.kind !== 'word') {
      compound ||= token.kind === 'compound' || token.kind === 'ampersand';
      if (token.operator === ')' || token.operator === '}') {
        // A word following a substitution may still be an argument of the outer command.
        if (groups.at(-1)?.end === token.operator) state = groups.pop().state;
        continue;
      }
      const end = GROUP_END.get(token.operator);
      if (end) {
        state.awaitingExecutable = false;
        groups.push({ end, state });
      }
      state = commandStart();
      continue;
    }
    if (state.redirectTarget) {
      state.redirectTarget = false;
      continue;
    }
    if (state.awaitingExecutable) {
      if (ASSIGNMENT.test(token.spelling)) continue;
      state.awaitingExecutable = false;
      const name = executableName(token.value);
      // An unquoted relative Windows path can also look like shell escapes.
      if (names.has(name) || names.has(executableName(token.spelling))) direct = index;
      state.wrapper = WRAPPERS.has(name);
    } else if (state.wrapper && bridgeReference.test(token.value)) {
      wrapped = true;
    }
  }

  return { direct, wrapped, compound };
}

export function classifyShellCall(command, { names = CLI_NAMES } = {}) {
  const bridgeNames = [...names];
  if (bridgeNames.length === 0) return UNRELATED;
  const bridgeReference = bridgeReferencePattern(bridgeNames);
  const tokens = tokenize(command);
  if (!tokens) return bridgeReference.test(command) ? bridgeOther('expansion') : UNRELATED;

  const { direct, wrapped, compound } = findCalls(
    tokens, new Set(bridgeNames.map(name => name.toLowerCase())), bridgeReference,
  );
  if (direct === -1) return wrapped ? bridgeOther('wrapper') : UNRELATED;
  if (tokens.some(token => token.kind === 'expansion' || token.expansion)) return bridgeOther('expansion');
  if (compound) return bridgeOther('compound');
  if (tokens.some(token => token.kind === 'redirection')) return bridgeOther('redirection');

  const args = tokens.slice(direct + 1);
  const [subcommand, agentFlag, agent, taskFlag, taskFile] = args.map(token => token.value);
  if (subcommand === 'run-admitted') return bridgeOther('run-admitted');
  if (subcommand !== 'run') return bridgeOther('not-run');
  const executableIndex = tokens[0].kind === 'ampersand' ? 1 : 0;
  if (direct !== executableIndex || !tokens[direct].simple || args.some(token => !token.simple) ||
      args.length !== 5 || agentFlag !== '--agent' || taskFlag !== '--task-file') {
    return bridgeOther('extra-arguments');
  }
  if (!/^codex-[a-z]+$/.test(agent)) return bridgeOther('bad-agent');
  if (!ABSOLUTE_PATH.test(taskFile)) return bridgeOther('relative-task-file');
  return Object.freeze({ kind: 'bridge-run', agent, taskFile });
}
