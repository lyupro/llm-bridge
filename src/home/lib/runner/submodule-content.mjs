/**
 * Plan_85 D27: Git skips dirty submodule content to keep child filters from running.
 * Build snapshots still need to see edits at a fixed child HEAD, so enumerate paths
 * without Git content comparisons and measure the files directly.
 */
import fs from 'node:fs';
import path from 'node:path';
import { listChildRepositoryPaths, listIndexedGitlinks } from './git-paths.mjs';
import { untrackedState } from './git-state.mjs';

const unreadable = 'U\tunreadable';
const isGitData = (file) => file.split('/').some((part) => part.toLowerCase() === '.git');
const isMissing = (error) => error.code === 'ENOENT' || error.code === 'ENOTDIR';

function safeParent(repo, file) {
  const parent = path.relative(fs.realpathSync(repo), fs.realpathSync(path.dirname(file)));
  return parent !== '..' && !parent.startsWith(`..${path.sep}`) && !path.isAbsolute(parent)
    && !isGitData(parent.split(path.sep).join('/'));
}

function childContentState(repo, file) {
  try {
    // A directory in a tracked path can have been replaced with a link into Git metadata.
    if (!safeParent(repo, file)) return unreadable;
  } catch (error) {
    return isMissing(error) ? 'U\tmissing' : unreadable;
  }
  return untrackedState(file, { followSymlinks: false, repoRoot: repo });
}

export function submoduleContentRows(repoRoot, { skip, ignored }) {
  const rows = [];
  const excluded = (file) => isGitData(file) || (skip && `${file}/`.startsWith(skip));
  const addUnreadable = (file) => {
    if (!ignored.has(file)) rows.push({ path: file, state: unreadable });
  };

  function visit(parent, gitlink, prefix) {
    const relative = `${prefix}${gitlink}`;
    if (excluded(relative)) return;
    const childRoot = path.join(parent, gitlink);
    let files;
    let links;
    try {
      // Check the gitlink directory before probing its .git marker, including symlink replacements.
      if (!safeParent(parent, childRoot) || !fs.lstatSync(childRoot).isDirectory()) return;
      const marker = fs.lstatSync(path.join(childRoot, '.git'));
      if (marker.isFile() || marker.isDirectory()) {
        files = listChildRepositoryPaths(childRoot);
        if (files !== null) links = listIndexedGitlinks(childRoot, { child: true });
      }
    } catch (error) {
      if (!isMissing(error)) addUnreadable(relative);
      return;
    }
    if (!files || !links) {
      addUnreadable(relative);
      return;
    }

    const childPrefix = `${relative}/`;
    const nested = new Set(links);
    for (const file of new Set(files)) {
      const full = `${childPrefix}${file}`;
      if (nested.has(file) || excluded(full) || ignored.has(full)) continue;
      rows.push({ path: full, state: childContentState(childRoot, path.join(childRoot, file)) });
    }
    for (const link of links) visit(childRoot, link, childPrefix);
  }

  for (const link of listIndexedGitlinks(repoRoot) ?? []) visit(repoRoot, link, '');
  return rows;
}
