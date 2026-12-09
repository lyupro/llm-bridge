/**
 * Writes one prompt buffer to the child's stdin and settles the definitive outcome of that write.
 *
 * Until 2026-12-10 every stdin error was swallowed and no outcome existed, so a receipt could not
 * tell a delivered prompt from one Codex never read (OW-098 D29, D30).
 */
import { createHash } from 'node:crypto';

// OW-098 D29 and D30 certify the exact outgoing buffer only after both write proofs.
// The caller keeps the buffer unchanged until the outcome settles.
export function sendStdin(child, buffer) {
  return new Promise((resolve) => {
    const { stdin } = child;
    let callbackSucceeded = false;
    let finished = false;
    let settled = false;
    let stdinSha256;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    const fail = (error) => settle({
      status: 'failed', stdinSha256: null, error: error?.code ?? error?.message ?? String(error),
    });
    const unknown = () => settle({ status: 'unknown', stdinSha256: null });
    const complete = () => {
      if (callbackSucceeded && finished) settle({ status: 'completed', stdinSha256, bytes: buffer.length });
    };

    child.once('exit', unknown);
    child.on('error', (error) => {
      // D29 ties send failure to write evidence. A failed spawn has no PID or running reader.
      if (child.pid == null) fail(error);
    });
    if (!stdin) {
      unknown();
      return;
    }

    // Codex can leave an EPIPE if it dies before reading. Even a late error must
    // stay handled so it cannot crash the runner after the send outcome settles.
    stdin.on('error', fail);
    stdin.once('close', unknown);
    stdin.once('finish', () => {
      finished = true;
      complete();
    });
    try {
      stdinSha256 = createHash('sha256').update(buffer).digest('hex');
      stdin.end(buffer, (error) => {
        if (error) return fail(error);
        callbackSucceeded = true;
        complete();
      });
    } catch (error) {
      fail(error);
    }
  });
}
