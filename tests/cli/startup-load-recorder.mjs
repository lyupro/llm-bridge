/** Records file loads before a guard can terminate the child process (OW-139 D1). */
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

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
