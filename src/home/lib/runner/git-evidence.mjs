/** Runs path-scoped Git evidence requests through the installed home's Git execution policy. */
import path from 'node:path';
import { runGit } from './git-exec.mjs';

const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const MAX_LOG_COUNT = 100;
const LOG_FORMAT = '--format=%H %s';
const HISTORY_FLAGS = ['--no-notes', '--no-show-signature', '--no-decorate'];
const OPERANDS_BY_OPERATION = new Map([
  ['status', []],
  ['diff-head', []],
  ['diff-base', ['base']],
  ['show', ['commit']],
  ['log', ['count']],
]);

function safeOperand(value) {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('-') &&
    !/[\s\p{Cc}^~:]|\.\.|@\{/u.test(value) &&
    !path.posix.isAbsolute(value) && !path.win32.isAbsolute(value);
}

function safePaths(values) {
  if (!Array.isArray(values)) return null;
  const paths = [];
  for (const value of values) {
    if (!safeOperand(value)) return null;
    const gitPath = path.sep === '\\' ? value.replaceAll('\\', '/') : value;
    if (gitPath.replace(/\/$/, '').split('/').some((part) => part === '' || part === '.')) return null;
    paths.push(gitPath);
  }
  return paths;
}

function gitFailure(result, deadline) {
  const code = result.error?.code;
  const causeCode = result.error?.cause?.code;
  if (code === 'ETIMEDOUT' || causeCode === 'ETIMEDOUT' || performance.now() > deadline) return 'timeout';
  if (code === 'ENOBUFS' || causeCode === 'ENOBUFS') return 'output-limit';
  if (result.error || result.status === null) return 'git-failed';
  return null;
}

function evidenceCommand(operation, commitId, count) {
  switch (operation) {
    case 'status': return ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'];
    case 'diff-head': return ['diff', '--no-renames', 'HEAD'];
    case 'diff-base': return ['diff', '--no-renames', `${commitId}...HEAD`];
    case 'show': return ['show', ...HISTORY_FLAGS, '--format=medium', '--no-ext-diff', '--no-renames', commitId];
    case 'log': return ['log', ...HISTORY_FLAGS, '--no-patch', LOG_FORMAT, `--max-count=${count}`];
  }
}

export function gitEvidence({ repo, paths, operation, operands = {}, limits = {} }) {
  const unavailable = (reason) => ({ ok: false, outcome: 'git-evidence-unavailable', operation, reason });
  const required = OPERANDS_BY_OPERATION.get(operation);
  if (!required) return unavailable('unknown-operation');
  if (!operands || typeof operands !== 'object' || Array.isArray(operands) ||
      Reflect.ownKeys(operands).some((key) => key !== 'paths' && !required.includes(key)) ||
      required.some((key) => !Object.hasOwn(operands, key))) return unavailable('bad-operand');

  const revision = operation === 'diff-base' ? operands.base : operation === 'show' ? operands.commit : undefined;
  if ((operation === 'diff-base' || operation === 'show') && !safeOperand(revision)) return unavailable('bad-operand');
  const count = operands.count;
  if (operation === 'log' && (!Number.isInteger(count) || count < 1 || count > MAX_LOG_COUNT)) {
    return unavailable('bad-operand');
  }

  const listed = paths?.kind === 'listed';
  if (!listed && paths?.kind !== 'whole') return unavailable('bad-operand');
  const allowed = listed ? safePaths(paths.list) : [];
  if (!allowed) return unavailable('bad-operand');
  if (listed && allowed.length === 0) return unavailable('no-paths');

  const narrowed = Object.hasOwn(operands, 'paths');
  const selected = narrowed ? safePaths(operands.paths) : allowed;
  if (!selected) return unavailable('bad-operand');
  if (narrowed && selected.length === 0) return unavailable('no-paths');
  if (listed && narrowed && selected.some((file) => !allowed.some((entry) =>
    file === entry || file.startsWith(entry.endsWith('/') ? entry : `${entry}/`)))) {
    return unavailable('path-outside-scope');
  }

  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return unavailable('bad-operand');
  const { maxBytes = DEFAULT_MAX_BYTES, timeoutMs = DEFAULT_TIMEOUT_MS } = limits;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) return unavailable('bad-operand');

  // D29 requires one deadline for resolution and evidence collection, including Git's filter lookup.
  const deadline = performance.now() + timeoutMs;
  let commitId;
  if (revision !== undefined) {
    const resolved = runGit(repo, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`],
      { timeout: timeoutMs });
    const failure = gitFailure(resolved, deadline);
    if (failure) return unavailable(failure);
    if (resolved.status !== 0) return unavailable('unknown-commit');
    commitId = resolved.stdout.trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitId)) return unavailable('git-failed');
  }

  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) return unavailable('timeout');
  // D29 scopes the output as well as history traversal. In particular, status must not pair
  // an authorized rename destination with a source path outside the scope.
  const args = [...evidenceCommand(operation, commitId, count), '--', ...selected.map((file) => `:(literal)${file}`)];
  const result = runGit(repo, args, { encoding: 'buffer', maxBuffer: maxBytes, timeout: remaining });
  const failure = gitFailure(result, deadline);
  if (failure) return unavailable(failure);
  if (result.status !== 0) return unavailable('git-failed');
  if (result.stdout.length > maxBytes) return unavailable('output-limit');
  return { ok: true, operation, output: result.stdout.toString('utf8') };
}
