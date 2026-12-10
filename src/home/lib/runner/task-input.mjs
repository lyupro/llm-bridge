/**
 * Settles the order header, task, sub-questions and verification command from the document,
 * and refuses before a run folder or a paid process can exist.
 *
 * Plan_63 D1/D8: transport arguments carry no order fields; file and stdin share this boundary.
 */
import { die, readTaskDocument } from './args.mjs';
import { EXIT } from './exit-codes.mjs';
import { questionKindRefusal } from './question-kind.mjs';
import { orderFromHeader, orderInputName, renderOrderProblems } from '../order-schema.mjs';
import { orderOptions } from './order-options.mjs';
import { repositoryRefusal, resolveOrderRepository } from './order-repository.mjs';
import { decisionsLedgerRefusal } from './decisions-ledger.mjs';
import { orderRuleMessage, orderLabelReason } from '../order-rules.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';

export function settleTaskInput(opts) {
  const { refusal, task, header, taskBody, settled } = settleTaskDocument({ opts, document: readTaskDocument(opts) });
  if (refusal) die(refusal.text, { action: refusal.action, exit: refusal.exit });
  Object.assign(opts, settled);
  return { task, header, taskBody };
}

export function settleTaskDocument({ opts, document }) {
  const { task, header, taskBody, questions: fileQuestions, verify: fileVerify } = document;
  const usage = (text) => ({ refusal: { text, action: 'usage', exit: EXIT.USAGE } });
  const { order, problems } = orderFromHeader(opts.agent, header);
  if (problems.length) {
    return usage(renderOrderProblems(opts.agent, problems));
  }
  const normalized = orderOptions(opts.agent, order);
  if (normalized.problems.length) {
    return usage(normalized.problems.map(({ label, reason }) => orderLabelReason(orderInputName(label), reason)).join('\n'));
  }
  const repositoryReason = order.has('repository') ? repositoryRefusal(order.get('repository')) : null;
  if (repositoryReason) {
    return usage(orderRuleMessage('repository-path', {
      context: 'task-input', label: orderInputName('repository'), reason: repositoryReason,
    }));
  }
  const repository = resolveOrderRepository({
    taskFile: opts['task-file'] ?? null,
    label: order.has('repository') ? order.get('repository') : undefined,
  });
  if (!repository.ok) {
    if (repository.violation === 'repository-label-invalid') {
      return usage(orderRuleMessage('repository-path', {
        context: 'task-input', label: orderInputName('repository'),
        reason: repositoryRefusal(repository.values.label),
      }));
    }
    const violations = {
      'repository-mismatch': 'mismatch',
      'repository-label-required': 'label-required',
      'repository-discovery-failed': 'discovery-failed',
      'repository-dubious-ownership': 'dubious-ownership',
    };
    const message = orderRuleMessage('repository-source', {
      ...repository.values, violation: violations[repository.violation],
      context: 'task-input', label: orderInputName('repository'),
    });
    if (repository.violation === 'repository-dubious-ownership') {
      return { refusal: { text: message, action: 'git-dubious-ownership', exit: EXIT.FAIL } };
    }
    return usage(message);
  }
  if (normalized.options.decisions !== null) {
    const reason = decisionsLedgerRefusal(repository.repo, normalized.options.decisions);
    if (reason) {
      return usage(orderRuleMessage('decisions-path', {
        context: 'task-input', label: orderInputName('decisions'), reason,
      }));
    }
  }
  const settled = {
    ...normalized.options,
    repo: repository.repo,
    continue: Boolean(header.grant),
    questions: fileQuestions.length ? fileQuestions : undefined,
    verify: fileVerify,
  };
  const effective = { ...opts, ...settled };
  // Still before the run folder exists and before a token of someone else's quota is touched,
  // which is where every refusal of this kind belongs.
  if (effective.agent === 'codex-scout' && header.grant?.kind !== 'resume' && !effective.questions?.length) {
    return usage(orderRuleMessage('scout-questions', { violation: 'missing' }));
  }
  if (effective.agent === 'codex-scout' && header.grant?.kind !== 'resume') {
    const refusal = questionKindRefusal(effective.questions);
    if (refusal) {
      return usage(orderRuleMessage('question-kind-marker', { context: 'task-input', refusal }));
    }
  }
  if (effective.noWait && effective.continue) {
    return usage(orderDiagnosticMessage('no-wait-grant-conflict', { grant: orderInputName(header.grant.kind) }));
  }
  return { task, header, taskBody, settled };
}
