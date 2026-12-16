/** Builds Node arguments that keep a launched test process inside a private account profile (OW-098 D47). */
import { realpathSync } from 'node:fs';
import { makeTempTree } from '../temp-tree.mjs';
import { accountProfilePreload } from './preload-url.mjs';

export function makeAccountProfile() {
  return realpathSync.native(makeTempTree('account-profile-'));
}

export function isolatedNodeArgs(profile, args) {
  return ['--import', accountProfilePreload(profile, process.env.LLM_BRIDGE_TEST_TMP), ...args];
}
