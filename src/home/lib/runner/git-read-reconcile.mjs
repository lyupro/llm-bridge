/** Retries Git-read launch retirement under Plan_85 D35 when worker cleanup could not finish. */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFileSync } from '../json-file.mjs';
import { readLaunch, readRegistration, requireField, validateRegistration } from './git-binding-records.mjs';
import { workerGenerationIdentity } from './git-binding-worker.mjs';
import { gitReadRegistryDir, retireLaunch } from './git-binding.mjs';
import { launchRetirementMarked } from './git-read-retire-marker.mjs';

const LAUNCH_RECORD = /^launch-[a-f0-9]{64}\.json$/;

function readRunEvidence(runDir, name) {
  try {
    return readJsonFileSync(path.join(runDir, name));
  } catch {
    // D35 still checks the other evidence when a run artifact is missing or unreadable.
    return null;
  }
}

function shouldRetire(launch, directory, stateDir, identity) {
  const { launchId, tokenKey, worker, retiredAt } = launch;
  if (!retiredAt && launchRetirementMarked({ stateDir, launchId })) return true;

  const index = tokenKey === null ? null : readRegistration(path.join(directory, `${tokenKey}.json`));
  // D35 retries the unlink if a previous retirement managed to write only the tombstone.
  if (retiredAt) return index !== null && index.reason !== 'unknown-binding';

  let runDir;
  let registrationError;
  if (index && index.reason !== 'unknown-binding') {
    try {
      requireField(!index.reason, 'registration');
      validateRegistration(index.registration);
      requireField(index.registration.launchId === launchId, 'launchId');
      runDir = index.registration.runDir;
      const state = readRunEvidence(runDir, 'status.json')?.state;
      if (typeof state === 'string' && state !== 'running') return true;
      if (readRunEvidence(runDir, 'meta.json')?.status) return true;
    } catch (error) {
      registrationError = error;
    }
  }
  if (worker) {
    const verdict = workerGenerationIdentity(worker, runDir, identity);
    if (verdict === 'dead' || verdict === 'foreign') return true;
  }
  if (registrationError) throw registrationError;
  return false;
}

function failure(launchId, error) {
  return { launchId, message: error instanceof Error ? error.message : String(error) };
}

export async function reconcileGitReadLaunches(options) {
  const retired = [];
  const failures = [];
  try {
    const { stateDir, now, retire = retireLaunch, identity } = options;
    const directory = gitReadRegistryDir(stateDir);
    for (const name of fs.readdirSync(directory)) {
      if (!LAUNCH_RECORD.test(name)) continue;
      let launchId = name;
      try {
        const launch = readLaunch(path.join(directory, name));
        if (!launch) throw new Error('Launch record disappeared during reconciliation');
        launchId = launch.launchId;
        if (!shouldRetire(launch, directory, stateDir, identity)) continue;
        await retire({ stateDir, launchId, now: now() });
        retired.push(launchId);
      } catch (error) {
        failures.push(failure(launchId, error));
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') failures.push(failure(null, error));
  }
  return { retired, failures };
}
