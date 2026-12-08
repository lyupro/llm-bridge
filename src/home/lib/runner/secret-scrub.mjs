/** Redacts output bytes without moving log offsets. */
const EMPTY = Buffer.alloc(0);
const MARKER = '<git-read-key-redacted>';

export function createSecretScrubber(secrets) {
  const entries = secrets.map((secret) => Buffer.from(secret)).filter((secret) => secret.length)
    .sort((a, b) => a.length - b.length)
    .map((secret) => ({ secret, marker: Buffer.from(MARKER.padEnd(secret.length, '-').slice(0, secret.length)) }));
  if (!entries.length) return { line: (buffer) => buffer, chunk: (buffer) => buffer, flush: () => EMPTY };

  const holdback = entries.at(-1).secret.length - 1;
  let pending = EMPTY;
  let maskedTail = EMPTY;

  function scrub(input, end, tail = EMPTY) {
    let output = input;
    if (tail.length) {
      output = Buffer.from(input);
      tail.copy(output);
    }
    // Scan the original bytes so a replacement cannot hide an overlapping match.
    const starts = entries.map(({ secret }) => input.indexOf(secret));
    for (;;) {
      let next = -1;
      let start = end;
      for (let i = 0; i < starts.length; i += 1) {
        if (starts[i] !== -1 && starts[i] < start) {
          next = i;
          start = starts[i];
        }
      }
      if (next === -1) return output;
      if (output === input) output = Buffer.from(input);
      const { secret, marker } = entries[next];
      marker.copy(output, start);
      starts[next] = input.indexOf(secret, start + 1);
    }
  }

  return {
    line: (buffer) => scrub(buffer, buffer.length),
    chunk(buffer) {
      const input = pending.length ? Buffer.concat([pending, buffer]) : buffer;
      const end = Math.max(0, input.length - holdback);
      // Only start matches with enough lookahead. Keep both versions of the tail
      // to finish redactions across the boundary while still matching original bytes.
      const output = scrub(input, end, maskedTail);
      pending = Buffer.from(input.subarray(end));
      maskedTail = Buffer.from(output.subarray(end));
      return output.subarray(0, end);
    },
    flush() {
      const output = scrub(pending, pending.length, maskedTail);
      pending = EMPTY;
      maskedTail = EMPTY;
      return output;
    },
  };
}
