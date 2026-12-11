/** Collects runner-observed Git-read evidence for a frozen review grant under Plan_85 D41. */
import { createHash } from 'node:crypto';
import { isGitCommitId } from '../git-commit-id.mjs';
import { parseJsonText } from '../json-file.mjs';

export const GIT_READ_WITNESS_VERSION = 1;

const MAX_ENTRIES = 32;
const MAX_CANDIDATES_PER_OPERATION = 8;
const SHELL_WORD = /^[A-Za-z0-9._-]+$/;
const OPERATIONS = new Set(['status', 'diff-head', 'diff-base', 'show', 'log']);
const POWERSHELL_COMMAND = /^(?:"(?:[^"\r\n]*[\\/])?(?:powershell|pwsh)\.exe"|(?:powershell|pwsh)\.exe) -Command "([^"\r\n]*)"$/i;
const SHELL_SYNTAX = /[\r\n\u0085\u2028\u2029|;&<>`]|\$\(/;

export function requiredGitReadOperations(grant) {
  const target = grant?.target;
  switch (target?.kind) {
    case 'uncommitted': return [{ operation: 'status' }, { operation: 'diff-head' }];
    case 'base': return isGitCommitId(target.commit) ? [{ operation: 'diff-base' }] : null;
    case 'commit': return isGitCommitId(target.commit) ? [{ operation: 'show', commit: target.commit }] : null;
    default: return null;
  }
}

function parseOrNull(label, text) {
  try {
    return parseJsonText(label, text);
  } catch {
    return null;
  }
}

function inspectCommand(command, cliName, token, obligations) {
  const source = POWERSHELL_COMMAND.exec(command)?.[1] ?? command;
  const commentAt = source.indexOf(' # ');
  const invocation = commentAt < 0 ? source : source.slice(0, commentAt);
  const [name, subcommand, requested, binding, key, ...operands] = invocation.split(' ');
  const operation = subcommand === 'git-read' && OPERATIONS.has(requested) ? requested : null;
  const refuse = (refused) => ({ operation, refused });

  // D41 credits a literal invocation over the whole grant, including when a shell comment follows it.
  if (name !== cliName || subcommand !== 'git-read' || binding !== '--binding' || !key ||
      SHELL_SYNTAX.test(source) || (commentAt >= 0 && commentAt + 3 === source.length)) {
    return refuse('extra-tokens');
  }
  if (key !== token) return refuse('foreign-key');
  const required = obligations?.find((entry) => entry.operation === operation);
  if (!required) return refuse('not-required');
  if (operation === 'show') {
    if (operands.length !== 2 || operands[0] !== '--commit') return refuse('extra-tokens');
    if (operands[1] !== required.commit) return refuse('wrong-commit');
  } else if (operands.length !== 0) {
    return refuse('extra-tokens');
  }
  return { operation, refused: null };
}

// Plan_85 D44/D47 require the observed direct call and the witness to use the same command rules.
export function gitReadCallOperation(command, { cliName, token, grant }) {
  if (typeof command !== 'string') return null;
  const { operation, refused } = inspectCommand(command, cliName, token, requiredGitReadOperations(grant));
  return refused === null ? operation : null;
}

function inspectOutput(output, operation, launchId, digest, protocolVersion) {
  if (typeof output !== 'string') return 'not-success';
  const text = output.replace(/\r?\n$/, '');
  if (!text.startsWith('{') || !text.endsWith('}')) return 'not-success';
  const response = parseOrNull('git-read output', text);
  if (response?.ok !== true || response.operation !== operation || typeof response.output !== 'string') {
    return 'not-success';
  }
  const receipt = response.receipt;
  if (receipt?.launchId !== launchId || receipt.digest !== digest || receipt.protocolVersion !== protocolVersion) {
    return 'receipt-mismatch';
  }
  return null;
}

export function createGitReadWitness({ token, launchId, digest, protocolVersion, grant, cliName }) {
  if (typeof token !== 'string' || !SHELL_WORD.test(token) || typeof cliName !== 'string' || !SHELL_WORD.test(cliName) ||
      typeof launchId !== 'string' || !launchId || typeof digest !== 'string' || !digest ||
      !Number.isInteger(protocolVersion)) {
    throw new TypeError('Git-read witness requires a binding key, CLI name, launch ID, digest, and protocol version.');
  }

  const obligations = requiredGitReadOperations(grant);
  const required = obligations?.map(({ operation }) => operation) ?? [];
  const credited = [];
  const uncredited = [];
  const candidates = [];
  let turnCompleted = false;
  let overflow = false;
  let captureLost = null;

  // The cap bounds refused calls only: a run of failed attempts must not hide a later proven call,
  // and a proven operation is recorded once, so `credited` never exceeds the grant's obligations.
  function observeLine(line) {
    const raw = Buffer.isBuffer(line) ? line.toString('utf8') : line;
    if (typeof raw !== 'string') return;
    const event = parseOrNull('Codex event', raw);
    if (event?.type === 'turn.completed') turnCompleted = true;
    const item = event?.item;
    if (event?.type !== 'item.completed' || item?.type !== 'command_execution' ||
        typeof item.command !== 'string' || !/\bgit-read\b/.test(item.command)) return;

    const { operation, refused } = inspectCommand(item.command, cliName, token, obligations);
    const item_id = typeof item.id === 'string' ? item.id.replaceAll(token, '[redacted]') : null;
    const entry = { operation, item_id };
    const output = item.aggregated_output;
    let reason = refused;
    if (captureLost !== null) reason = 'capture-lost';
    else if (item.status !== 'completed' || item.exit_code !== 0) reason = 'exit-status';
    else if (!reason) reason = inspectOutput(output, operation, launchId, digest, protocolVersion);
    if (reason) {
      if (uncredited.length < MAX_ENTRIES) uncredited.push({ ...entry, refused: reason });
      return;
    }

    // Plan_85 D44/D47 need exact evidence for the delivery join. Retain repeat successes
    // before public deduplication and signal overflow so ambiguity remains visible.
    if (candidates.filter((candidate) => candidate.operation === operation).length < MAX_CANDIDATES_PER_OPERATION) {
      candidates.push({
        operation,
        command: item.command,
        bytes: Buffer.from(output, 'utf8'),
        exitCode: item.exit_code,
        status: item.status,
      });
    } else {
      overflow = true;
    }

    if (credited.some((recorded) => recorded.operation === operation)) return;
    credited.push({
      ...entry,
      output_bytes: Buffer.byteLength(output, 'utf8'),
      output_sha256: createHash('sha256').update(output, 'utf8').digest('hex'),
    });
  }

  function noteCaptureLoss(reason) {
    if (typeof reason !== 'string' || !reason) throw new TypeError('Git-read capture loss requires a reason.');
    captureLost ??= reason.replaceAll(token, '[redacted]');
  }

  function summary() {
    return {
      version: GIT_READ_WITNESS_VERSION,
      launch_id: launchId,
      digest,
      required: [...required],
      credited: credited.map((entry) => ({ ...entry })),
      uncredited: uncredited.map((entry) => ({ ...entry })),
      missing: required.filter((operation) => !credited.some((entry) => entry.operation === operation)),
      capture_lost: captureLost,
      delivery: 'unverified',
    };
  }

  // Plan_85 D44/D47 keep raw output and binding-bearing commands in memory for the judge.
  function deliveryEvidence() {
    return {
      turnCompleted,
      captureLost,
      overflow,
      candidates: candidates.map((candidate) => ({ ...candidate, bytes: Buffer.from(candidate.bytes) })),
    };
  }

  return { observeLine, noteCaptureLoss, summary, deliveryEvidence };
}
