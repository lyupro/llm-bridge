/**
 * Lists what lies in the package home, classified by the home registry, without crossing a link.
 *
 * Plan_65 D4 trusts the root as written: a relocated home or LLM_BRIDGE_HOME may legitimately
 * reach it through a link. Below that root, links and junctions stay and are named, never read
 * through or removed. Walking ancestors first prevents even an lstat below a discovered link.
 * Only ENOENT means gone; every other read failure must stay visible to a later removal planner.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  HOME_ARTIFACTS,
  HOME_DIRECTORIES,
  RECIPIENT_HOMES_DIR,
  classifyHomePath,
  homeArtifact,
  isRecipientRulesDirectory,
} from '../src/home/lib/home-registry.mjs';
import { classifySandboxSetupFile } from './sandbox-setup-removal.mjs';

function knownDirectories(imageMembers) {
  const directories = new Set(HOME_DIRECTORIES);
  const addAncestors = (relative) => {
    let parent = path.posix.dirname(relative);
    while (parent !== '.' && parent !== '/') {
      directories.add(parent);
      parent = path.posix.dirname(parent);
    }
  };
  for (const artifact of HOME_ARTIFACTS) {
    if (artifact.rootKind !== 'brand') continue;
    if (Array.isArray(artifact.primary)) {
      for (const relative of artifact.primary) addAncestors(relative);
    } else if (typeof artifact.primary.dir === 'string') {
      directories.add(artifact.primary.dir);
      addAncestors(artifact.primary.dir);
    }
  }
  for (const relative of imageMembers) addAncestors(relative);
  return directories;
}

const byRelative = (left, right) => (
  left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0
);

export function inspectHome(brandRoot, {
  imageMembers = [],
  sandboxSetupRoot = null,
  lstat = fs.lstatSync,
  readdir = fs.readdirSync,
} = {}) {
  const result = {
    root: 'present',
    rootCode: null,
    files: [],
    unknown: [],
    links: [],
    errors: [],
    directories: [],
  };
  try {
    // D4 deliberately follows the root itself, unlike every entry below it.
    if (!fs.statSync(brandRoot).isDirectory()) {
      result.root = 'error';
      result.rootCode = 'ENOTDIR';
      return result;
    }
  } catch (error) {
    result.root = error.code === 'ENOENT' ? 'missing' : 'error';
    result.rootCode = error.code === 'ENOENT' ? null : error.code;
    return result;
  }

  const known = knownDirectories(imageMembers);
  const recordError = (relative, error) => {
    if (error.code !== 'ENOENT') result.errors.push({ relative, code: error.code });
  };
  const walk = (relative) => {
    const absolute = relative ? path.join(brandRoot, ...relative.split('/')) : brandRoot;
    const inSandboxSetup = sandboxSetupRoot !== null && path.relative(sandboxSetupRoot, absolute) === '';
    let names;
    try {
      names = readdir(absolute);
    } catch (error) {
      recordError(relative, error);
      return error.code !== 'ENOENT';
    }
    for (const name of names) {
      const target = path.join(absolute, name);
      let child = relative ? `${relative}/${name}` : name;
      const isSandboxSetup = sandboxSetupRoot !== null && path.relative(sandboxSetupRoot, target) === '';
      // Keep the registry's spelling when Windows returns a differently cased directory name.
      if (isSandboxSetup) child = path.relative(brandRoot, sandboxSetupRoot).split(path.sep).join('/');
      else if (sandboxSetupRoot !== null && path.relative(path.dirname(sandboxSetupRoot), target) === '') child = 'state';
      const inRecipient = child === RECIPIENT_HOMES_DIR || child.startsWith(`${RECIPIENT_HOMES_DIR}/`);
      let stats;
      try {
        stats = lstat(target);
      } catch (error) {
        recordError(child, error);
        continue;
      }
      if (stats.isSymbolicLink()) {
        result.links.push({ relative: child });
      } else if (stats.isFile()) {
        // D14 reserves the recipient homes for Codex apart from the registered rules artifact.
        const match = inSandboxSetup ? classifySandboxSetupFile(name)
          : isSandboxSetup ? null : classifyHomePath(child, { imageMembers: inRecipient ? [] : imageMembers });
        if (match) {
          result.files.push({ relative: child, ...match, removal: homeArtifact(match.id).removal });
        } else {
          result.unknown.push({ relative: child, kind: 'file' });
        }
      } else if (stats.isDirectory()) {
        // An undeclared folder is unknown as a whole: its contents cannot be ours, and an
        // operator's large folder (a backup, a checkout) must not be walked to say so.
        if (isSandboxSetup || (!inSandboxSetup && (inRecipient ? isRecipientRulesDirectory(child) : known.has(child)))) {
          if (walk(child)) result.directories.push({ relative: child });
        } else {
          result.unknown.push({ relative: child, kind: 'directory' });
        }
      } else {
        result.unknown.push({ relative: child, kind: 'other' });
      }
    }
    return true;
  };
  walk('');
  for (const list of [result.files, result.unknown, result.links, result.errors]) list.sort(byRelative);
  // Deepest first: the order in which a later empty-folder removal can take them down.
  result.directories.sort((left, right) => (
    right.relative.split('/').length - left.relative.split('/').length || byRelative(left, right)
  ));
  return result;
}
