/** Publishes report files once at checked Markdown paths inside the recorded repository. */
import fs from 'node:fs';
import path from 'node:path';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../src/home/lib/publish-once.mjs';

function contains(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function checkLocation(file, repo, runDir) {
  if (!contains(repo, file)) throw new Error('Destination is outside the recorded repository.');
  if (contains(runDir, file)) throw new Error('Destination is inside the run folder.');
}

function destinationDirectory(repo, runDir, segments) {
  let current = repo;
  for (const segment of segments) {
    current = path.join(current, segment);
    checkLocation(current, repo, runDir);
    if (!fs.lstatSync(current, { throwIfNoEntry: false })) {
      try {
        fs.mkdirSync(current);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    current = fs.realpathSync.native(current);
    checkLocation(current, repo, runDir);
    if (!fs.statSync(current).isDirectory()) throw new Error('A destination parent is not a directory.');
  }
  return current;
}

function existingFile(file, repo, runDir) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  const physical = fs.realpathSync.native(file);
  checkLocation(physical, repo, runDir);
  const entry = fs.statSync(physical);
  if (entry.isDirectory()) throw new Error('Destination is a directory.');
  if (!entry.isFile()) throw new Error('Destination must be a regular file.');
  return physical;
}

export function publishReportDestination({ repo, runDir, destination, bytes, action, companionBytes }) {
  if (typeof repo !== 'string' || !path.isAbsolute(repo)) {
    throw new Error('Run must record an absolute repository root in status.json.');
  }
  const target = path.resolve(repo, destination);
  if (!contains(repo, target)) throw new Error('Destination is outside the recorded repository.');
  const relative = path.relative(repo, target);
  if (!relative.endsWith('.md') || (process.platform === 'win32' && relative.includes(':'))) {
    throw new Error('Destination must be a Markdown file path ending in .md.');
  }
  const physicalRepo = fs.realpathSync.native(repo);
  const physicalRun = fs.realpathSync.native(runDir);
  const segments = relative.split(path.sep);
  const name = segments.pop();
  const parent = destinationDirectory(physicalRepo, physicalRun, segments);
  const file = path.join(parent, name);
  checkLocation(file, physicalRepo, physicalRun);

  const options = {
    checkDestination(candidate) {
      // OW-142 D2 stages beside the checked parent and rechecks it before installing the link.
      const physicalParent = fs.realpathSync.native(parent);
      checkLocation(physicalParent, physicalRepo, physicalRun);
      if (physicalParent !== parent) throw new Error(`Destination parent changed during ${action}.`);
      return existingFile(candidate, physicalRepo, physicalRun);
    },
    mapLinkError(error) {
      const reason = error.code ?? error.message;
      return new Error(`Cannot publish report with a non-replacing hard link on the destination volume (${reason}).`, { cause: error });
    },
  };
  const relativePath = relative.split(path.sep).join('/');
  if (companionBytes === undefined) {
    const { outcome } = publishRunBytesOnce(file, bytes, options);
    return { outcome, relativePath };
  }

  const companionPath = `${relativePath.slice(0, -3)}.probes.md`;
  const companion = path.join(parent, `${name.slice(0, -3)}.probes.md`);
  // OW-143 D2 checks both destinations before publishing either, then makes the report visible last.
  for (const [target, label, expected] of [[file, relativePath, bytes], [companion, companionPath, companionBytes]]) {
    try {
      const existing = options.checkDestination(target);
      if (existing && !fs.readFileSync(existing).equals(expected)) {
        throw new Error('Destination already exists with different bytes.');
      }
    } catch (error) {
      throw new Error(`${JSON.stringify(label)}: ${error.message}`, { cause: error });
    }
  }

  const first = publishRunBytesOnce(companion, companionBytes, options);
  try {
    const second = publishRunBytesOnce(file, bytes, options);
    const outcome = first.outcome === 'published' ? first.outcome : second.outcome;
    return { outcome, relativePath, companionPath };
  } catch (error) {
    throw new Error(`${JSON.stringify(relativePath)}: ${failureMessage(error)} ${JSON.stringify(companionPath)} is already in place.`, { cause: error });
  }
}

export function oneLine(message) {
  return message.replace(/[\r\n\u2028\u2029]+/g, ' ');
}

function failureMessage(error) {
  return error.code === PUBLISH_CONFLICT
    ? error.cause?.message ?? 'Destination already exists with different bytes.'
    : error.message;
}

export function reportFailure(command, error) {
  return { exitCode: 1, output: `${command}: ${oneLine(failureMessage(error))}` };
}
