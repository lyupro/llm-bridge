/** Chooses the account home that a preloaded test process may resolve (OW-098 D47). */
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function strictlyInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

const initialHome = os.userInfo().homedir;

/**
 * A test that replaces os.userInfo after the preload checks the account lookup itself, so its folder
 * wins over the suite profile. Only a folder inside the suite root counts: the operator's never does.
 */
export function testAccountHome(root, profile) {
  try {
    const { homedir } = os.userInfo();
    if (homedir !== initialHome && strictlyInside(root, realpathSync.native(homedir))) return homedir;
  } catch {
    // A missing or unreadable home is not a test's own folder.
  }
  return profile;
}
