/** Owns the receipt and notice lines a run call prints and the syntax their three readers accept.
 *
 * OW-098 D7: runner/stdout-arrivals.mjs is a different thing — it records when Codex subprocess
 * stdout lines arrived.
 */

const RUN = 'RUN=';
const ATTACH = 'ATTACH=';
const STARTED = 'STARTED ';
const ORDER_ID = 'order-id=';
const STARTED_AT = 'started=';
const RUN_ID = 'run-id=';
const CONTINUED = 'CONTINUED=';
const FROM = 'from=';

const REPLY_RECEIPT = new RegExp(String.raw`(?:${RUN}|${ATTACH})(.+?)(?:\r?\n|$)`, 'g');
const REPLY_FIELDS = new RegExp(String.raw`\s+(?:${ORDER_ID}|${STARTED_AT}).*$`);
const TRAILING_RUN_ID = new RegExp(String.raw` ${RUN_ID}(\S+)\r?$`);

export function runLabel() {
  return RUN;
}

export function attachLabel() {
  return ATTACH;
}

export function startedLabel() {
  return STARTED.trimEnd();
}

export function runReference(path) {
  return `${RUN}${path}`;
}

export function attachReference(path) {
  return `${ATTACH}${path}`;
}

function runIdSuffix(runId) {
  return typeof runId === 'string' && runId !== '' ? ` ${RUN_ID}${runId}` : '';
}

export function runLine(runDir, orderId, runId) {
  return `${runReference(runDir)} ${ORDER_ID}${orderId}${runIdSuffix(runId)}`;
}

export function startedLine({ agent, slug, orderId, workerPid }) {
  return `${STARTED}agent=${agent} slug=${slug} ${ORDER_ID}${orderId} worker-pid=${workerPid}`;
}

export function repeatHintLine(orderLabel) {
  return `To get the verdict, repeat the identical command with the same ${orderLabel}; it will attach to this run and will not start a second run.`;
}

export function attachLine(runDir, orderId, startedAt, runId) {
  return `${attachReference(runDir)} ${ORDER_ID}${orderId} ${STARTED_AT}${startedAt}${runIdSuffix(runId)}`;
}

/** OW-098 D36: recognize the suffix only after the receipt metadata, since paths can contain it. */
export function receiptRunId(line) {
  if (typeof line !== 'string' || line.includes('\n')) return null;
  const isAttach = line.startsWith(ATTACH);
  if (!isAttach && !line.startsWith(RUN)) return null;
  const field = TRAILING_RUN_ID.exec(line);
  if (!field) return null;
  const orderField = line.lastIndexOf(' ' + ORDER_ID, field.index);
  if (orderField < (isAttach ? ATTACH.length : RUN.length)) return null;
  if (isAttach && line.lastIndexOf(' ' + STARTED_AT, field.index) <= orderField) return null;
  return field[1];
}

export function savedReplyNotice(startedAt) {
  return `This is the answer of the previous run started at ${startedAt}; no new work was started.`;
}

export function liveAttachNotice(startedAt) {
  return `Attached to the run already in progress since ${startedAt}; no new work was started, and this invocation is waiting for its verdict.`;
}

export function pendingNotice(elapsed) {
  return `Run is still in progress; elapsed ${elapsed}.`;
}

export function noRunNotice(orderId) {
  return `No run exists for order id ${JSON.stringify(String(orderId ?? ''))}; --no-wait never starts a new run.`;
}

export function continuedLine(childDir, parentRun) {
  return `${CONTINUED}${childDir} ${FROM}${parentRun}`;
}

export function continuationNotice() {
  return "The run above stopped and was continued automatically in the same Codex thread; the verdict below is the continuation's.";
}

/** Plan_63 D10: extracts the first run folder reported by the runner's own stdout. */
export function firstStdoutReceiptDir(output) {
  if (typeof output !== 'string') return null;
  const line = output.split('\n').find((value) => value.startsWith(RUN) || value.startsWith(ATTACH));
  if (line === undefined) return null;
  const receiptLine = line.replace(/\r$/, '');
  const start = receiptLine.indexOf('=') + 1;
  const end = receiptLine.lastIndexOf(' ' + ORDER_ID);
  return end > start ? receiptLine.slice(start, end) : null;
}

/**
 * Either line names the run folder. `RUN=` is printed by the call that starts a run, `ATTACH=`
 * by the repeat that joins it — and since the launcher stopped waiting, the reply carrying the
 * verdict is the stdout of the attaching call. Matching only `RUN=` would block every honest
 * answer given under the new contract as "did not delegate at all".
 */
export function replyReceiptDirs(reply) {
  return [...reply.matchAll(REPLY_RECEIPT)].map((match) => cleanReceiptDir(match[1]));
}

export function cleanReceiptDir(value) {
  return value.trim().replace(REPLY_FIELDS, '').replace(/[`"'*]+$/g, '');
}

export function hasStartedLine(output) {
  return output.split(/\r?\n/).some((line) => line.startsWith(STARTED));
}
