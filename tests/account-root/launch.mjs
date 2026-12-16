/** Builds Node arguments that keep a launched test process inside a private account profile (OW-098 D47). */
import { realpathSync } from 'node:fs';
import { makeTempTree } from '../temp-tree.mjs';

export function makeAccountProfile() {
  return realpathSync.native(makeTempTree('account-profile-'));
}

export function isolatedNodeArgs(profile, args) {
  if (typeof profile !== 'string' || profile.length === 0) {
    throw new TypeError('isolatedNodeArgs requires an account profile');
  }
  const preload = new URL('./preload.mjs', import.meta.url);
  preload.searchParams.set('profile', profile);
  // D47: the child may drop the entire environment, so carry both paths in the import.
  preload.searchParams.set('root', realpathSync.native(process.env.LLM_BRIDGE_TEST_TMP));
  return ['--import', preload.href, ...args];
}
