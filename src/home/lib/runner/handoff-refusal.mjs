/** OW-098 D14: Refuses new grants under an order handed off after LIMIT or UNAVAILABLE. */
import path from 'node:path';
import { format } from 'node:util';
import { orderInputName } from '../order-schema.mjs';
import { orderRuleMessage } from '../order-rules.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { NEXT_ACTION_VARIANTS } from '../order-diagnostics/next-action.mjs';
import { readJson } from '../write-meta.mjs';
import { lastRunHints, sameRun } from './continuation-outcome.mjs';
import { GRANT_POLICY, RECORDED_STATUS_NAMES, grantPolicyOf, isRecordedStatus, recordedStatus } from './recorded-statuses.mjs';

const handoffActionDiagnostic = 'missing next-action variant for handoff status "%s"';
for (const status of RECORDED_STATUS_NAMES) {
  if (grantPolicyOf(status) === GRANT_POLICY.HANDOFF && !NEXT_ACTION_VARIANTS.includes(recordedStatus(status).stopBlocker)) {
    throw new Error(format(handoffActionDiagnostic, status));
  }
}

export function handoffRefusal(runsRootPath, chain, orderId, grant, agent) {
  const last = chain[chain.length - 1];
  if (!last || !grant?.run || !sameRun(runsRootPath, grant.run, last)) return null;
  const runDir = path.join(runsRootPath, last);
  const verdict = readJson(path.join(runDir, 'meta.json'))?.status;
  if (!isRecordedStatus(verdict) || grantPolicyOf(verdict) !== GRANT_POLICY.HANDOFF) return null;
  const wanted = String(orderId ?? '').trim();
  if (String(readJson(path.join(runDir, 'status.json'))?.order_id ?? '').trim() !== wanted) return null;

  const rule = grant.kind === 'continue' ? 'continuation-grant-usable' : `${grant.kind}-grant-usable`;
  const message = [orderRuleMessage(rule, {
    violation: 'handoff', labelName: orderInputName(grant.kind), run: grant.run, status: verdict, orderId: wanted,
    hints: lastRunHints(runsRootPath, chain, agent),
  }), orderDiagnosticMessage('run-not-created')].join(' ');
  return { message, action: recordedStatus(verdict).stopBlocker };
}
