/** Plan_85 D29 and D31 require typed Git evidence requests to reach the binding handler in the installed home. */
import { renderCommandHelp } from './command-help.mjs';
import { loadHomeModule } from './home-module.mjs';
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';

const CLI_NAME = CLI_NAMES[0];
const COMMAND_PROTOCOL = 1;

const OPERATIONS = ['status', 'diff-head', 'diff-base', 'show', 'log'];
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const DECIMAL = /^[0-9]+$/;
const HOME_FAILURE = `The installed Git-read command failed. Run ${CLI_NAME} update.`;

function parseOperands(operation, args) {
  const operands = {};
  if (operation === 'show') {
    const [option, commit] = args;
    if (option !== '--commit' || !commit || !COMMIT_ID.test(commit)) {
      return { error: 'show requires --commit <full-object-id>.' };
    }
    operands.commit = commit;
    args = args.slice(2);
  }
  if (operation === 'log') {
    const [option, decimal] = args;
    const count = Number(decimal);
    if (option !== '--count' || !DECIMAL.test(decimal) || !Number.isSafeInteger(count) || count < 1) {
      return { error: 'log requires --count <positive-decimal-integer>.' };
    }
    operands.count = count;
    args = args.slice(2);
  }
  if (args.length > 0) {
    const [option, ...paths] = args;
    if (option !== '--paths') return { error: 'Unexpected option or operand.' };
    if (paths.length === 0 || paths.some((file) => !file || file.startsWith('-'))) {
      return { error: '--paths must be last and contain one or more paths.' };
    }
    operands.paths = paths;
  }
  return { operands };
}

function validateEntry(entry) {
  if (entry.GIT_READ_COMMAND_PROTOCOL !== COMMAND_PROTOCOL ||
      typeof entry.runGitReadCommand !== 'function' || typeof entry.gitReadHandshake !== 'function') {
    throw new Error(`Expected Git-read command protocol ${COMMAND_PROTOCOL}, a runGitReadCommand export, and a gitReadHandshake export`);
  }
  return entry;
}

function help(io) {
  io.log(renderCommandHelp(GIT_READ_COMMAND));
  return 0;
}

async function handler(argv, io, { homeRoot, cwd = process.cwd(), now = new Date() } = {}) {
  if (argv.length === 1 && argv[0] === '--help') return help(io);

  const [operation, binding, token, ...args] = argv;
  function print(result, exitCode) {
    // D33 treats the binding as a credential, including when it appears in evidence or diagnostics.
    io.log(JSON.stringify(result, (field, value) =>
      binding === '--binding' && token && typeof value === 'string'
        ? value.replaceAll(token, '[redacted]') : value));
    return exitCode;
  }

  const handshake = operation === '--handshake' && argv.length === 1;
  let operands;
  if (!handshake) {
    if (!OPERATIONS.includes(operation)) {
      return print({ ok: false, outcome: 'usage', reason: 'Expected a git-read operation.' }, 2);
    }
    if (binding !== '--binding' || !token) {
      return print({ ok: false, outcome: 'usage', reason: 'An operation must be followed by --binding <key>.' }, 2);
    }
    const parsed = parseOperands(operation, args);
    if (parsed.error) return print({ ok: false, outcome: 'usage', reason: parsed.error }, 2);
    operands = parsed.operands;
  }

  let result;
  try {
    const { value: entry, root, error } = await loadHomeModule({
      command: 'git-read',
      what: 'the Git-read command',
      relativePath: 'lib/runner/git-read-command.mjs',
      validate: validateEntry,
      homeRoot,
    });
    if (error) return print({ ok: false, outcome: 'home-unavailable', reason: error }, 1);
    const { gitReadHandshake, runGitReadCommand } = entry;
    if (handshake) {
      const { homeRoot: installedRoot, homeId, homeProtocol } = await gitReadHandshake({ homeRoot: root });
      return print({
        ok: true, outcome: 'handshake', homeRoot: installedRoot, homeId, commandProtocol: COMMAND_PROTOCOL, homeProtocol,
      }, 0);
    }
    result = await runGitReadCommand({ homeRoot: root, token, operation, operands, cwd, now });
  } catch {
    return print({ ok: false, outcome: 'home-unavailable', reason: HOME_FAILURE }, 1);
  }
  return print(result, result.outcome === 'git-evidence-unavailable' ? 3 : 0);
}

export const GIT_READ_COMMAND = {
  name: 'git-read',
  summary: "Read repository evidence authorized by a run's launch binding",
  usage: [
    `${CLI_NAME} git-read status --binding <key> [--paths <path> [<path> ...]]`,
    `${CLI_NAME} git-read diff-head --binding <key> [--paths <path> [<path> ...]]`,
    `${CLI_NAME} git-read diff-base --binding <key> [--paths <path> [<path> ...]]`,
    `${CLI_NAME} git-read show --binding <key> --commit <full-object-id> [--paths <path> [<path> ...]]`,
    `${CLI_NAME} git-read log --binding <key> --count <positive-decimal-integer> [--paths <path> [<path> ...]]`,
    `${CLI_NAME} git-read --handshake`,
    `${CLI_NAME} git-read --help`,
  ],
  section: 'public',
  help,
  handler,
};
