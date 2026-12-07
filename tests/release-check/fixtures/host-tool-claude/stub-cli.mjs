/** Witnesses each probe launch and emits fixed UTF-8 bytes for comparison at the MCP boundary. */
import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

appendFileSync(process.env.HOST_TOOL_STUB_ARGV, `${JSON.stringify(process.argv.slice(2))}\n`, 'utf8');

// Plan_84 S4c3b5 needs a complete receipt while the interruption fixture is still held.
const receipt = process.env.HOST_TOOL_STUB_RECEIPT;
if (receipt !== undefined) process.stdout.write(`${receipt}\n`);

const release = process.env.HOST_TOOL_STUB_RELEASE;
if (release) {
  const deadline = Date.now() + 15_000;
  while (!existsSync(release)) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the test to release the stub.');
    await wait(25);
  }
}

process.stdout.write(Buffer.from('Grüße\r\nПривет\r\n', 'utf8'));
process.stderr.write('stub stderr\r\n');
process.exitCode = Number(process.env.HOST_TOOL_STUB_EXIT_CODE ?? 0);
