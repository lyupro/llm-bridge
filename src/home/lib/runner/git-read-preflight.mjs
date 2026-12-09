/** D29/D37 resolve the git-read command inside the Codex sandbox so the check sees the model's PATH. */
import path from 'node:path';
import { BRAND_HOME } from '../brand-home.mjs';
import { CLI_NAMES } from '../cli-names.mjs';
import { parseJsonText } from '../json-file.mjs';
import { directoryDigest } from '../kernel-lock.mjs';
import { sandboxModeFor } from './codex-args.mjs';
import { codexSpawnSpec, spawnCaptured } from './codex-cmd.mjs';
import { GIT_READ_COMMAND_PROTOCOL } from './git-read-command.mjs';
import { runSandboxArgs } from './sandbox-flags.mjs';
import { PROBED_PLATFORMS } from './sandbox-probe.mjs';

const CLI_NAME = CLI_NAMES[0];

export async function checkGitReadCommand({
  agent, repo, platform = process.platform, run = spawnCaptured, timeoutMs = 30_000,
  homeRoot = BRAND_HOME.root, homeId, protocol = GIT_READ_COMMAND_PROTOCOL,
}) {
  if (!PROBED_PLATFORMS.has(platform)) return { outcome: 'skipped' };
  const sandbox = sandboxModeFor(agent);
  if (typeof repo !== 'string' || !repo) throw new TypeError('Git-read preflight requires a repository path.');
  if (homeId === undefined) homeId = directoryDigest(homeRoot);

  const handshake = [CLI_NAME, 'git-read', '--handshake'];
  const argv = platform === 'win32' ? ['cmd', '/d', '/c', ...handshake] : handshake;
  const spec = codexSpawnSpec([
    'sandbox', ...runSandboxArgs(platform), '-c', `sandbox_mode=${sandbox}`, '--', ...argv,
  ], platform);

  let result;
  try {
    result = await run(spec.command, spec.args, {
      ...spec.options, cwd: repo, encoding: 'utf8', timeout: timeoutMs,
    });
  } catch (error) {
    result = { error };
  }

  const refused = (cause, expected, observed) => ({
    outcome: 'refused', cause, command: argv.join(' '), expected, observed,
    stderrTail: String(result.stderr ?? '').slice(-300),
  });
  if (result.error) return refused(result.error.code === 'ETIMEDOUT' ? 'timeout' : 'spawn-failed');
  if (result.status !== 0) return refused('exit-status', 0, result.status);

  const stdout = String(result.stdout ?? '');
  const line = stdout.replace(/\r?\n$/, '');
  const malformed = () => refused('malformed-output', null, stdout.slice(-300));
  if (!line.trim() || /[\r\n]/.test(line)) return malformed();
  let reply;
  try {
    reply = parseJsonText('git-read --handshake stdout', line);
  } catch {
    return malformed();
  }
  if (reply?.ok !== true || reply.outcome !== 'handshake') return malformed();
  if (reply.commandProtocol !== protocol) return refused('command-protocol-mismatch', protocol, reply.commandProtocol);
  if (reply.homeProtocol !== protocol) return refused('home-protocol-mismatch', protocol, reply.homeProtocol);

  const expectedRoot = path.resolve(homeRoot);
  const sameRoot = typeof reply.homeRoot === 'string' && (platform === 'win32'
    ? reply.homeRoot.toLowerCase() === expectedRoot.toLowerCase()
    : reply.homeRoot === expectedRoot);
  if (!sameRoot) return refused('home-root-mismatch', expectedRoot, reply.homeRoot);
  if (reply.homeId !== homeId) return refused('home-id-mismatch', homeId, reply.homeId);
  return { outcome: 'ok', homeRoot, homeId, protocol };
}
