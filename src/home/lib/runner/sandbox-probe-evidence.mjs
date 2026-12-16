/** OW-134 D4: future Windows sandbox checks may reuse only complete, unambiguous evidence. */

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const closed = (record) => isRecord(record) && record.completion === 'closed';

export function sandboxProbeSettled(result) {
  if (!isRecord(result)) return false;
  const { attempts, witness } = result;
  if (!Array.isArray(attempts) || attempts.length === 0) return false;
  for (let index = 0; index < attempts.length; index += 1) {
    if (!closed(attempts[index])) return false;
  }
  return (!Object.hasOwn(result, 'witness') && witness === undefined) || closed(witness);
}

export function sandboxProbeReusable(result) {
  if (!sandboxProbeSettled(result) || result.outcome !== 'alive' || result.attempts.length !== 1) return false;
  const { attempts, witness } = result;
  const attempt = attempts[0];
  return attempt.form === 'flagged' && attempt.status === 0 && attempt.marker === true
    && witness?.exit === 0 && ['observed', 'mismatch', 'no-python'].includes(witness.status);
}
