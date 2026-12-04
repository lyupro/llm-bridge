/** Evaluates dispatcher orders in refusal order for any host before a run is created. */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFileSync } from './json-file.mjs';
import { taskFingerprint } from './meta/chain.mjs';
import { orderDiagnosticMessage } from './order-diagnostics.mjs';
import { orderRuleMessage } from './order-rules.mjs';
import { orderFromHeader, renderOrderProblems } from './order-schema.mjs';
import { checkOutgoingRefusal } from './order-text-record.mjs';
import { withActionRow } from './runner/args.mjs';
import { conflictingOrderOwner, orderOwnerConflictText } from './runner/order-owner.mjs';
import { repositoryRefusal, resolveOrderRepository } from './runner/order-repository.mjs';
import { resolveProjectRunsDir } from './runner/project-dir.mjs';
import { runsRoot } from './runner/runs-root.mjs';
import { parseTaskDocument } from './runner/task-file.mjs';
import { parseTaskHeader, taskHeaderRefusal } from './task-header.mjs';

const REPOSITORY_VIOLATIONS = {
  'repository-mismatch': 'mismatch',
  'repository-label-required': 'label-required',
  'repository-discovery-failed': 'discovery-failed',
  'repository-dubious-ownership': 'dubious-ownership',
};

function refusal(ruleId, reason, action) {
  const text = withActionRow(reason, action);
  checkOutgoingRefusal(text, 'deny');
  return { ok: false, ruleId, text };
}

function readStatus(file) {
  try {
    return readJsonFileSync(file);
  } catch {
    return null;
  }
}

function findOrderOwner(repo, orderId, taskHash) {
  try {
    // OW-073: owner history belongs to the task repository, regardless of the host cwd.
    const projectRunsDir = resolveProjectRunsDir(runsRoot(), repo, { create: false }).dir;
    // A folder whose status is missing or unreadable must not hide another run's ownership.
    const runs = fs.readdirSync(projectRunsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ run: entry.name, status: readStatus(path.join(projectRunsDir, entry.name, 'status.json')) }))
      .filter(({ status }) => status);
    const owner = conflictingOrderOwner(runs, orderId, taskHash);
    if (owner) return { owner, ownerDir: path.join(projectRunsDir, owner.run) };
  } catch {
    // The 2026-08-15 collision guard is diagnostic: uncertain disk state must not block real work.
  }
  return null;
}

export function evaluateOrder({ agent, taskFilePath, gitRoot }) {
  let rawTask;
  try {
    rawTask = fs.readFileSync(taskFilePath);
  } catch (err) {
    // OW-073, advisor r3: a recognized call must not slip past the repository check.
    return refusal('task-file-readable', orderDiagnosticMessage('task-file-readable', { message: err.message }), 'usage');
  }

  // Plan_75 D5: malformed metadata must not disappear into the disk-state guard.
  const parsed = parseTaskHeader(rawTask.toString('utf8'));
  const headerRefusal = taskHeaderRefusal(parsed);
  if (headerRefusal) return refusal('task-header', headerRefusal, 'usage');
  const { order, problems } = orderFromHeader(agent, parsed);
  if (problems.length) {
    const message = [renderOrderProblems(agent, problems), orderDiagnosticMessage('run-not-created')].join('\n');
    return refusal('order-schema', message, 'usage');
  }

  const label = order.get('repository');
  if (order.has('repository')) {
    const reason = repositoryRefusal(label);
    if (reason) return refusal('repository-path', reason, 'usage');
  }
  // OW-073: a grant cannot authorize a task whose repository disagrees with its label.
  const repository = resolveOrderRepository({ taskFile: taskFilePath, label, gitRoot });
  if (!repository.ok) {
    const { violation, values } = repository;
    if (violation === 'repository-label-invalid') {
      return refusal(violation, repositoryRefusal(values.label), 'usage');
    }
    const message = [orderRuleMessage('repository-source', {
      ...values, violation: REPOSITORY_VIOLATIONS[violation],
    }), orderDiagnosticMessage('run-not-created')].join('\n');
    return refusal(violation, message, violation === 'repository-dubious-ownership' ? 'git-dubious-ownership' : 'usage');
  }

  const accepted = { ok: true, agent, parsed, order, repository, rawTask, taskDocument: null };
  let taskHash;
  try {
    accepted.taskDocument = parseTaskDocument(parsed.body);
    if (!parsed.grant) taskHash = taskFingerprint(accepted.taskDocument.task);
  } catch (error) {
    // Task-body errors are available to callers that validate launch readiness.
    return { ...accepted, taskDocumentError: error };
  }
  // Plan_63 D9 / OW-054: only a grant from a validated header and order skips the owner check.
  if (parsed.grant) return accepted;

  const orderId = order.get('order id');
  const conflict = findOrderOwner(repository.repo, orderId, taskHash);
  // OW-077: keep refusal formatting outside the best-effort history read catch.
  if (conflict) return refusal('order-id-owner', orderOwnerConflictText(conflict.owner, conflict.ownerDir, orderId), 'usage');
  return accepted;
}
