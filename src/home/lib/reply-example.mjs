/** Renders dispatcher attach examples from the receipt formatters to prevent the drift recorded in OW-098 D8. */
import { attachLine, liveAttachNotice } from './run-receipts.mjs';
import { ORDER_AGENTS } from './order-schema.mjs';

export const REPLY_EXAMPLES = Object.freeze({
  'codex-build': Object.freeze({
    runDir: String.raw`<artifact root>\myproject\2026-07-30_1412_retry`,
    orderId: 'retry-fetch',
    startedAt: '2026-07-30T14:12:03.000Z',
  }),
  'codex-scout': Object.freeze({
    runDir: String.raw`<artifact root>\myproject\2026-07-30_1412_hooks`,
    orderId: 'hooks-double-load',
    startedAt: '2026-07-30T14:12:03.000Z',
  }),
  'codex-review': Object.freeze({
    runDir: String.raw`<artifact root>\myproject\2026-07-30_1412_review-auth`,
    orderId: 'review-auth',
    startedAt: '2026-07-30T14:12:03.000Z',
  }),
  'codex-advisor': Object.freeze({
    runDir: String.raw`<artifact root>\myproject\2026-09-22_1412_advisor`,
    orderId: 'service-boundary',
    startedAt: '2026-09-22T14:12:03.000Z',
  }),
  'codex-arbiter': Object.freeze({
    runDir: String.raw`<artifact root>\myproject\2026-09-22_1412_arbiter`,
    orderId: 'storage-fork',
    startedAt: '2026-09-22T14:12:03.000Z',
  }),
});

export function renderAttachExample(agentType) {
  if (!ORDER_AGENTS.includes(agentType)) throw new Error(`Unknown dispatcher agent: ${String(agentType)}`);
  const { runDir, orderId, startedAt } = REPLY_EXAMPLES[agentType];
  return `${attachLine(runDir, orderId, startedAt)}\n${liveAttachNotice(startedAt)}`;
}
