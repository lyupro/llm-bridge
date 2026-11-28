/**
 * Records dirty files' start bytes so Plan_60 D3a can distinguish this run's flags from earlier uncommitted work.
 */
import fs from 'node:fs';
import path from 'node:path';
import { headSha, runsPrefixInside } from './git-state.mjs';
import { diffNames, listUntrackedPaths } from './git-paths.mjs';
import { readJsonFileSync } from '../json-file.mjs';

export const FLAG_BASELINE_VERSION = 1;
export const FLAG_BASELINE_MANIFEST = 'flags-baseline.json';
export const FLAG_BASELINE_DIR = 'flags-baseline';
export const FLAG_BASELINE_LIMITS = Object.freeze({
  perFileBytes: 1024 * 1024,
  perRunBytes: 32 * 1024 * 1024,
});

export function captureFlagBaseline({ runDir, repoRoot, isGitRepo, limits = FLAG_BASELINE_LIMITS }) {
  const manifest = {
    version: FLAG_BASELINE_VERSION,
    head: '',
    complete: false,
    reason: '',
    limits: { ...limits },
    files: [],
  };
  if (!isGitRepo) {
    manifest.reason = 'not a git repository';
  } else {
    const head = headSha(repoRoot);
    // rev-parse prints the literal HEAD on an unborn branch; it is not a start commit.
    manifest.head = head === 'HEAD' ? '' : head;
    if (!manifest.head) {
      manifest.reason = 'no start commit';
    } else {
      const dirty = diffNames(repoRoot, 'HEAD');
      const untracked = listUntrackedPaths(repoRoot);
      if (dirty === null || untracked === null) {
        manifest.reason = 'git listing failed';
      } else {
        const tracked = new Set(dirty);
        const skip = runsPrefixInside(repoRoot);
        const names = [...new Set([...dirty, ...untracked])]
          .filter((name) => !(skip && `${name}/`.startsWith(skip)))
          .sort();
        let total = 0;
        for (const [index, name] of names.entries()) {
          const entry = { path: name, tracked: tracked.has(name), state: 'unreadable' };
          manifest.files.push(entry);
          const full = path.join(repoRoot, name);
          let content;
          try {
            const stat = fs.lstatSync(full);
            if (!stat.isFile()) continue;
            if (stat.size > limits.perFileBytes) {
              entry.state = 'truncated';
              continue;
            }
            if (total + stat.size > limits.perRunBytes) {
              entry.state = 'over-run-cap';
              continue;
            }
            content = fs.readFileSync(full);
          } catch (error) {
            if (error.code === 'ENOENT') entry.state = entry.tracked ? 'deleted' : 'absent';
            continue;
          }
          // Recheck actual bytes: the file may have grown since its metadata was read.
          if (content.length > limits.perFileBytes) {
            entry.state = 'truncated';
          } else if (total + content.length > limits.perRunBytes) {
            entry.state = 'over-run-cap';
          } else if (content.subarray(0, 8000).includes(0)) {
            entry.state = 'binary';
          } else {
            const copyDir = path.join(runDir, FLAG_BASELINE_DIR);
            fs.mkdirSync(copyDir, { recursive: true });
            const copy = `${index}.bin`;
            fs.writeFileSync(path.join(copyDir, copy), content);
            Object.assign(entry, { state: 'copied', copy, bytes: content.length });
            total += content.length;
          }
        }
        manifest.complete = manifest.files.every((entry) =>
          ['copied', 'deleted', 'absent'].includes(entry.state));
        if (!manifest.complete) manifest.reason = 'some start contents are unknown';
      }
    }
  }
  fs.writeFileSync(path.join(runDir, FLAG_BASELINE_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export function readFlagBaseline(runDir) {
  try {
    const manifest = readJsonFileSync(path.join(runDir, FLAG_BASELINE_MANIFEST));
    return manifest?.version === FLAG_BASELINE_VERSION ? manifest : null;
  } catch {
    return null;
  }
}

const CLEANUP_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY']);
const CLEANUP_WAIT = new Int32Array(new SharedArrayBuffer(4));
const CLEANUP_FILE_SYSTEM = {
  unlinkSync: (file) => fs.unlinkSync(file),
  rmSync: (file, options) => fs.rmSync(file, options),
  appendFileSync: (file, text, encoding) => fs.appendFileSync(file, text, encoding),
};

// OW-108: Windows locks on temporary evidence must not discard results or mask the scan error.
function removeFlagEvidence(runDir, target, operation, {
  fileSystem = CLEANUP_FILE_SYSTEM,
  now = () => performance.now(),
  sleep = (ms) => Atomics.wait(CLEANUP_WAIT, 0, 0, ms),
} = {}) {
  try {
    const deadline = now() + 2_000;
    for (;;) {
      try {
        if (operation === 'unlink') fileSystem.unlinkSync(target);
        else fileSystem.rmSync(target, { recursive: true, force: true });
        return;
      } catch (error) {
        if (error?.code === 'ENOENT') return;
        if (!CLEANUP_RETRY_CODES.has(error?.code)) throw error;
        const remaining = deadline - now();
        if (remaining <= 0) throw error;
        sleep(Math.min(25, remaining));
      }
    }
  } catch (error) {
    try {
      fileSystem.appendFileSync(path.join(runDir, 'stderr.log'),
        `\nWarning: flag cleanup ${operation} ${JSON.stringify(target)} (${error?.code ?? 'UNKNOWN'})\n`, 'utf8');
    } catch {
      // OW-108: even an inaccessible log must leave the scan's result or error intact.
    }
  }
}

export function removeFlagHeadCopy(runDir, file, cleanup) {
  removeFlagEvidence(runDir, file, 'unlink', cleanup);
}

export function removeFlagBaselineCopies(runDir, cleanup = undefined) {
  removeFlagEvidence(runDir, path.join(runDir, FLAG_BASELINE_DIR), 'recursive removal', cleanup);
}
