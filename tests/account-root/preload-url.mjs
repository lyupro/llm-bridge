/**
 * Builds the import URL that binds the account-root preload to one private profile (OW-098 D47).
 *
 * It stays apart from launch.mjs because scripts/run-tests.mjs needs it too: launch.mjs reaches
 * node:test through temp-tree.mjs, and a runner that loads node:test prints an empty summary of
 * its own after the suite's.
 */
import { realpathSync } from 'node:fs';

export function accountProfilePreload(profile, suiteRoot) {
  if (typeof profile !== 'string' || profile.length === 0) {
    throw new TypeError('The account profile preload requires an account profile');
  }
  const preload = new URL('./preload.mjs', import.meta.url);
  preload.searchParams.set('profile', realpathSync.native(profile));
  // D47: the child may drop the entire environment, so carry both paths in the import.
  preload.searchParams.set('root', realpathSync.native(suiteRoot));
  return preload.href;
}
