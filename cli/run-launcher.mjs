/** Loads the installed runner because Plan_62 D17 makes the brand home the runtime source of truth. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveBrandHome } from '../src/home/lib/brand-home.mjs';

function installedRunner(io) {
  const home = resolveBrandHome({ homedir: os.homedir(), env: process.env });
  const entry = path.join(home.root, 'lib', 'run-codex.mjs');
  if (!fs.existsSync(entry)) {
    io.error(`llm-bridge run: llm-bridge is not installed in ${home.root}. Run llm-bridge install.`);
    return null;
  }
  return { root: home.root, entry };
}

export async function runCodex(args = [], io = console) {
  const runner = installedRunner(io);
  if (!runner) return 1;
  const { runCodexCommand } = await import(pathToFileURL(runner.entry).href);
  return runCodexCommand(args);
}

export async function runHelp(io) {
  const runner = installedRunner(io);
  if (!runner) return 1;

  // OW-098 D3 ties help to the installed runner version.
  const contract = path.join(runner.root, 'lib', 'runner', 'run-contract.mjs');
  let output;
  try {
    if (!fs.existsSync(contract)) throw new Error('lib/runner/run-contract.mjs is missing');
    const { renderRunContract } = await import(pathToFileURL(contract).href);
    if (typeof renderRunContract !== 'function') throw new Error('renderRunContract is not a function');
    output = renderRunContract();
  } catch (error) {
    const reason = String(error?.message ?? error).replace(/[\r\n]+/g, ' ');
    io.error(`llm-bridge run: cannot load the run contract in ${runner.root}. ${reason}. Run llm-bridge update.`);
    return 1;
  }
  io.log(output);
  return 0;
}
