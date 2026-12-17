import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, test } from 'node:test';
import {
  adoptRun, ownAttempt, ownsAttempt, releaseAttempt, setRun, setWorkerDir,
} from '../../src/home/lib/runner/run-context.mjs';

const parent = 'parent-run';
const child = 'child-run';

afterEach(() => {
  releaseAttempt(parent);
  releaseAttempt(child);
  setWorkerDir(null);
  setRun(null, null);
});

test('no attempt is owned by default, including null', () => {
  assert.equal(ownsAttempt(parent), false);
  assert.equal(ownsAttempt(null), false);
});

test('only the folder that was marked can be released', () => {
  ownAttempt(parent);
  assert.equal(ownsAttempt(parent), true);
  assert.equal(ownsAttempt(child), false);

  releaseAttempt(child);
  assert.equal(ownsAttempt(parent), true);

  releaseAttempt(parent);
  assert.equal(ownsAttempt(parent), false);
  assert.equal(ownsAttempt(null), false);
});

test('setRun preserves ownership for the same folder and clears it on a move', () => {
  setRun(parent, 'codex-scout');
  ownAttempt(parent);

  setRun(parent, 'codex-review');
  assert.equal(ownsAttempt(parent), true);

  setRun(child, 'codex-review');
  assert.equal(ownsAttempt(parent), false);
  assert.equal(ownsAttempt(child), false);
});

test('setWorkerDir compares the new folder with the current run', () => {
  setWorkerDir(child);
  setRun(parent, 'codex-scout');
  ownAttempt(parent);

  setWorkerDir(parent);
  assert.equal(ownsAttempt(parent), true);

  setWorkerDir(child);
  assert.equal(ownsAttempt(parent), false);
  assert.equal(ownsAttempt(child), false);
});

test('adopting a continuation clears the parent mark before child admission', () => {
  setWorkerDir(parent);
  ownAttempt(parent);

  adoptRun(child, 'codex-scout');
  assert.equal(ownsAttempt(parent), false);
  assert.equal(ownsAttempt(child), false);
});

test('launcher owns its registered attempt through pre-start refusals until successful spawn', () => {
  const source = fs.readFileSync(new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url), 'utf8');
  const registration = source.indexOf('registerAttempt(');
  const registrationEnd = source.indexOf('\n        });', registration);
  const own = source.indexOf('ownAttempt(runDir)');
  const refusals = [...source.matchAll(/\bwriteOwnedRefusal\(/g)];
  const unsafeBranch = source.indexOf('if (unsafe) {');
  const unsafeBranchEnd = source.indexOf('\n    }', unsafeBranch);
  const origin = source.indexOf('const origin = recordDeliveryOrigin({');
  const spawnPromise = source.indexOf('const started = await new Promise(');
  const spawnError = source.indexOf("worker.once('error',", spawnPromise);
  const spawnErrorEnd = source.indexOf('\n      });', spawnError);
  const spawnPromiseEnd = source.indexOf('\n    });', spawnPromise);
  const successfulSpawn = source.indexOf('if (!started) return EXIT.FAIL;');
  const release = source.indexOf('releaseAttempt(runDir)');
  const unref = source.indexOf('worker.unref()');

  // OW-098 7.4f1: registration grants the mark, and successful spawn transfers responsibility.
  assert.ok(registration >= 0 && registration < registrationEnd && registrationEnd < own);
  assert.equal(refusals.length, 3);
  assert.doesNotMatch(source, /\bwriteFailure\(/);
  assert.ok(own < unsafeBranch && unsafeBranch < refusals[0].index);
  assert.ok(unsafeBranchEnd < origin && origin < refusals[1].index);
  assert.ok(spawnPromise < spawnError && spawnError < refusals[2].index);
  assert.ok(spawnPromiseEnd < successfulSpawn && successfulSpawn < release && release < unref);

  // OW-098 7.4f2: wait for the shared refusal writer while the launcher still owns the attempt.
  const unsafeExit = source.indexOf('return EXIT.FAIL;', refusals[0].index);
  const originExit = source.indexOf('return EXIT.FAIL;', refusals[1].index);
  const spawnRefused = source.indexOf('resolve(false)', refusals[2].index);
  assert.ok(refusals[0].index < unsafeExit && unsafeExit < unsafeBranchEnd);
  assert.ok(refusals[1].index < originExit && originExit < spawnPromise);
  assert.ok(refusals[2].index < spawnRefused && spawnRefused < spawnErrorEnd && spawnErrorEnd < spawnPromiseEnd);
  const unsafe = source.slice(unsafeBranch, unsafeBranchEnd);
  const originConflict = source.slice(origin, originExit);
  const spawnFailure = source.slice(spawnError, spawnErrorEnd);
  const directReplyPrint = /\b(?:console\.\w+|process\.(?:stdout|stderr)\.write|deps\.writeStderr)\(\s*reply\b/;
  assert.match(unsafe, /\bawait\s+writeOwnedRefusal\(/);
  assert.match(originConflict, /\bawait\s+writeOwnedRefusal\(/);
  assert.match(spawnFailure, /\}\)\.then\(\(\) => resolve\(false\), reject\)/);
  for (const branch of [unsafe, originConflict, spawnFailure]) {
    assert.match(branch, /\bwriteOwnedRefusal\(\{\s*runDir,\s*agent: opts\.agent,\s*route: 'console',/);
    assert.doesNotMatch(branch, directReplyPrint);
  }
  const writer = fs.readFileSync(new URL('../../src/home/lib/runner/owned-refusal.mjs', import.meta.url), 'utf8');
  assert.match(writer, /\broute === 'console' \? deps\.closeOwnedConsoleAttempt : deps\.closeWorkerAttempt/);
  assert.match(writer, /\bconst \{ meta, reply \} = deps\.writeFailure\(runDir, agent, reason, failure\);\s*close\(runDir,\s*\{\s*reply,\s*observations:/);
  assert.doesNotMatch(writer, directReplyPrint);

  // OW-098 D22: reject unsafe arguments before claiming ownership under the attempt gate.
  const handoff = source.indexOf('prepareLauncherHandoff(');
  const handoffRefusal = source.indexOf('refuseLauncherHandoff(');
  const handoffExit = source.indexOf('return EXIT.FAIL;', handoffRefusal);
  const orderWrite = source.indexOf('writeWorkerOrder(');
  assert.ok(originExit < handoff && handoff < handoffRefusal);
  assert.ok(handoffRefusal < handoffExit && handoffExit < orderWrite && orderWrite < spawnPromise);
});
