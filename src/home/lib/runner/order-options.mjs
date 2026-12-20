/** Normalises one order's values into runner options, whatever channel carried them (Plan_63 D5). */
import { orderRuleMessage } from '../order-rules.mjs';
import path from 'node:path';
import { decisionsPathRefusal, isChangesetValue, parseMcpNames } from '../order-values.mjs';

export function orderOptions(agentType, order) {
  const options = { orderId: (order.get('order id') ?? '').trim() };
  const problems = [];
  options.decisions = null;
  if (order.has('decisions')) {
    const value = order.get('decisions');
    const reason = decisionsPathRefusal(value);
    if (reason) problems.push({ label: 'decisions', reason });
    else options.decisions = path.posix.normalize(value);
  }
  // Left unset when absent: the role's configured profile fills the gap, and a default here would always win.
  // Plan_56 step 3 leaves effort support to the live catalogue and Codex at run start.
  if (order.has('effort')) {
    options.effort = order.get('effort');
    if (!options.effort || /\s/.test(options.effort)) {
      problems.push({ label: 'effort',
        reason: orderRuleMessage('effort-value', { value: options.effort }) });
    }
  }
  if (order.has('mcp')) {
    const { names, reason } = parseMcpNames(order.get('mcp'));
    if (reason) problems.push({ label: 'mcp', reason });
    else options.mcp = names;
  }
  // OW-073: only the task-file repository resolver may choose the target repository.
  options.slug = (order.get('slug') || options.orderId).replace(/[^A-Za-z0-9._-]+/g, '-');
  // Plan_29 incident: a generic slug let an honest order inherit a days-old chain.
  if (!/[A-Za-z0-9]/.test(options.slug)) {
    problems.push({ label: order.has('slug') ? 'slug' : 'order id',
      reason: orderRuleMessage('run-slug', { value: options.slug }) });
  }
  options.changeset = order.has('changeset') ? order.get('changeset') : 'uncommitted';
  if (!isChangesetValue(options.changeset)) {
    problems.push({ label: 'changeset', reason: orderRuleMessage('changeset-value', { value: options.changeset }) });
  }
  const declaredScopePatterns = (order.get('scope') || '').split(',').map((p) => p.trim()).filter(Boolean);
  options.scopeNewPatterns = (order.get('scope new') || '').split(',').map((p) => p.trim()).filter(Boolean);
  // Plan_27 keeps ordinary patterns strict: only paths named explicitly as new may be absent.
  options.scopePatterns = [...declaredScopePatterns, ...options.scopeNewPatterns];
  if (order.has('phase')) options.phase = order.get('phase');
  return { options, problems };
}
