/**
 * Resolves where the package's host-side files live: the brand home and the files seeded into it.
 *
 * One resolver, because the rule existed twice and the two copies disagreed. Until 2026-08-26 the
 * runtime built the path to config.json from its own module directory, so `llm-bridge run` read
 * the seed shipped inside the package while the operator edited `~/.lyupro/.llm-bridge/config.json`.
 * A model and an effort pinned there on 5 August never reached a single run — every run silently
 * used defaults, `env.json` recorded `"models": {}`, three releases shipped with it, and `doctor`
 * kept confirming the setting because the CLI resolved the path correctly.
 *
 * The environment and the home directory are injectable so no test needs the operator's real home;
 * `source` is reported because a path chosen by an override and one chosen by default must be
 * distinguishable wherever the setting is shown.
 * The occupancy root is the one path that deliberately ignores the brand-home override because
 * one physical working tree must map to one occupancy record regardless of package configuration (OW-098 D39).
 */
import os from 'node:os';
import path from 'node:path';
import { ENV_KEYS, HOME_DIR_NAME } from './package-identity.mjs';

export function brandStateDir(root) {
  return path.join(root, 'state');
}

export function resolveBrandHome({ homedir = os.homedir(), env = process.env } = {}) {
  const overridden = Boolean(env[ENV_KEYS.home]);
  const root = path.resolve(
    overridden ? env[ENV_KEYS.home] : path.join(homedir, '.lyupro', HOME_DIR_NAME),
  );
  return {
    root,
    source: overridden ? ENV_KEYS.home : 'default',
    stateDir: brandStateDir(root),
    configPath: path.join(root, 'config.json'),
    conventionsPath: path.join(root, 'conventions.md'),
  };
}

// OW-098 D39 and OW-134 D5: all bridge homes for the OS account share the same state folders.
export function resolveAccountStateDir(leaf, { userHomedir = os.userInfo().homedir } = {}) {
  return path.resolve(userHomedir, '.lyupro', HOME_DIR_NAME, 'state', leaf);
}

export function resolveOccupancyRoot(options) {
  return resolveAccountStateDir('occupancy', options);
}

export function resolveSandboxSetupRoot(options) {
  return resolveAccountStateDir('sandbox-setup', options);
}

// Account data belongs to the home being purged only at its matching state path (OW-134 D5).
export function accountStateDirInHome(brandRoot, leaf, accountRoot) {
  const inside = path.resolve(brandStateDir(brandRoot), leaf);
  return path.relative(accountRoot, inside) === '' ? inside : null;
}

/**
 * Resolved once per process, deliberately: a run reads its configuration in the launcher and must
 * not see the answer change underneath it. Code that needs the answer for another home — a test, an
 * installer targeting `--host` — calls resolveBrandHome() with that home instead of editing the
 * environment after import, which would not be seen here.
 */
export const BRAND_HOME = resolveBrandHome();
export const BRAND_STATE_DIR = BRAND_HOME.stateDir;
export const BRAND_CONFIG_PATH = BRAND_HOME.configPath;
export const BRAND_CONVENTIONS_PATH = BRAND_HOME.conventionsPath;
