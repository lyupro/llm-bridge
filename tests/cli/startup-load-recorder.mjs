/** Measures which package files a fresh CLI process loads, including guards that call exit (OW-139 D1). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BIN = path.join(ROOT, 'bin', 'llm-bridge.mjs');
const PRELOAD = new URL('./startup-load-recorder.mjs?record', import.meta.url).href;

// Importing the measurement helper in a test must leave that test's loader alone.
if (import.meta.url === PRELOAD) {
  const record = process.env.LLM_BRIDGE_STARTUP_RECORD;
  const failedURL = process.env.LLM_BRIDGE_STARTUP_FAIL_URL;
  registerHooks({
    load(url, context, nextLoad) {
      if (url === failedURL) throw new Error('injected command module load failure');
      const result = nextLoad(url, context);
      if (url.startsWith('file:') && url !== import.meta.url) {
        // An installed guard can call process.exit(), so a buffered write could lose the evidence.
        appendFileSync(record, `${JSON.stringify(fileURLToPath(url))}\n`, 'utf8');
      }
      return result;
    },
  });
}

function packageFiles(files, root) {
  return files.map((file) => path.relative(root, file).split(path.sep).join('/'))
    .filter((relative) => relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative));
}

export async function recordStartup(args, { home, input, failedURL, env } = {}) {
  // Load node:test-owned fixture support in the measuring process only.
  const { isolatedNodeArgs, makeAccountProfile } = await import('../account-root/launch.mjs');
  const profile = makeAccountProfile();
  const homeRoot = home ?? profile;
  const record = path.join(profile, 'startup-loads.jsonl');
  const child = spawnSync(process.execPath, isolatedNodeArgs(profile, ['--import', PRELOAD, BIN, ...args]), {
    encoding: 'utf8',
    windowsHide: true,
    input,
    env: {
      ...process.env,
      ...env,
      LLM_BRIDGE_HOME: homeRoot,
      LLM_BRIDGE_STARTUP_RECORD: record,
      LLM_BRIDGE_STARTUP_FAIL_URL: failedURL ?? '',
    },
  });
  assert.ifError(child.error);
  const files = readFileSync(record, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const loaded = new Set([
    ...packageFiles(files, ROOT),
    ...(home ? packageFiles(files, home).map((file) => `home/${file}`) : []),
  ]);
  assert.ok(loaded.has('bin/llm-bridge.mjs'), 'The recorder must see the real CLI entry point');
  return { child, homeRoot, loaded };
}

export function assertBudget(loaded, ceiling) {
  assert.ok(loaded.size <= ceiling, `Loaded ${loaded.size} files, ceiling ${ceiling}: ${[...loaded].sort().join(', ')}`);
}
