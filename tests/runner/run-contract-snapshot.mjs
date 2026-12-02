/** Generates the repository snapshot so changes to the public run contract appear in review diffs (OW-098 D5). */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInvokedDirectly } from '../../cli/invoked-directly.mjs';
import { renderRunContract } from '../../src/home/lib/runner/run-contract.mjs';

const repositoryUrl = new URL('../../', import.meta.url);
export const repositoryRoot = fileURLToPath(repositoryUrl);
export const snapshotPath = 'docs/run-contract.md';
export const snapshotFile = new URL(snapshotPath, repositoryUrl);
export const snapshotNote = '> This is a repository snapshot. On a host, `llm-bridge run --help` describes the installed contract.';

const generatorPath = relative(repositoryRoot, fileURLToPath(import.meta.url)).split(sep).join('/');
export const regenerateCommand = `node ${generatorPath}`;
export const checkCommand = `${regenerateCommand} --check`;

export function renderSnapshot() {
  const contract = renderRunContract({ version: false });
  return [snapshotNote, '', '```text', contract, '```', ''].join('\n');
}

export function contractFingerprint(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

export function isSnapshotCurrent(bytes) {
  return bytes !== null && Buffer.from(renderSnapshot(), 'utf8').equals(bytes);
}

function readSnapshotBytes() {
  // Read raw bytes so newline conversion or invalid UTF-8 cannot hide drift (OW-098 D5).
  try {
    return readFileSync(snapshotFile);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function main(args) {
  const check = args.length === 1 && args[0] === '--check';
  if (args.length !== 0 && !check) {
    console.error(`Usage: ${regenerateCommand} [--check]`);
    return 2;
  }

  const text = renderSnapshot();
  const fingerprint = contractFingerprint(text);
  if (check) {
    const matches = isSnapshotCurrent(readSnapshotBytes());
    console.log(`${snapshotPath} ${fingerprint}`);
    return matches ? 0 : 1;
  }

  writeFileSync(snapshotFile, text, 'utf8');
  console.log(`${snapshotPath} ${fingerprint}`);
  return 0;
}

if (isInvokedDirectly(process.argv[1], import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
