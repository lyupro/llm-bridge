/** OW-098 D57: Execute one disposable order through the shipped codex-build runner. */
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexArgs } from '../../src/home/lib/runner/codex-args.mjs';
import { runCodex } from '../../src/home/lib/runner/codex-cmd.mjs';
import { validMarker } from './survival-writer.mjs';

export const ORDER_FILE = 'trial-order.json';
export const RETURN_FILE = 'runner-return.json';

export function within(root, candidate) {
  const delta = relative(root, candidate);
  return delta === '' || (!isAbsolute(delta) && delta !== '..' && !delta.startsWith(`..${sep}`));
}

export function validateOrder(order) {
  if (order?.version !== 1 || order.case !== 'worker-death' ||
      ![order.repo, order.evidence, order.codex?.executable].every((value) =>
        typeof value === 'string' && isAbsolute(value) && !value.includes('\0')) ||
      within(order.repo, order.evidence) || within(order.evidence, order.repo) ||
      typeof order.codex.versionLine !== 'string' || typeof order.prompt !== 'string' || !order.prompt.trim() ||
      !validMarker(order.marker) || !Number.isSafeInteger(order.expiry) || order.expiry <= 0 ||
      ![order.profile?.effort, order.profile?.model, order.profile?.speed].every((value) => typeof value === 'string') ||
      !order.profile.effort.trim() ||
      !Array.isArray(order.isolationFlags) || !order.isolationFlags.every((flag) => typeof flag === 'string' && flag.length)) {
    throw new Error('Invalid survival trial order');
  }
  return order;
}

export async function runOrder(order, { run = runCodex, write = writeFileSync } = {}) {
  const { repo, evidence, codex, prompt, profile, isolationFlags } = validateOrder(order);
  const args = codexArgs({ agent: 'codex-build', repo }, evidence, false, profile, isolationFlags);
  const result = await run(args, prompt, join(evidence, 'events.jsonl'), 0, { cwd: repo, codex });
  write(join(evidence, RETURN_FILE), JSON.stringify(result), 'utf8');
  return result;
}

async function main([evidence, ...extra]) {
  if (extra.length || !evidence || !isAbsolute(evidence)) throw new Error('Specify the absolute evidence directory');
  const order = validateOrder(JSON.parse(readFileSync(join(evidence, ORDER_FILE), 'utf8')));
  if (relative(order.evidence, evidence) !== '') throw new Error('Order evidence directory does not match');
  await runOrder(order);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch { process.exitCode = 1; }
}
