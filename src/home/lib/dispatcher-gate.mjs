/** Holds dispatchers to the ordered runner because the 2026-09-23 TradeForge incident let one write and hand back without running it. */
import { canonicalRunCommand, sameCommand } from './dispatcher-command.mjs';
import { readTranscriptOrder } from './dispatcher-order-reader.mjs';
import { ownTranscriptPath } from './dispatcher-order.mjs';
import { HANDBACK_TOOL } from './hook-definitions.mjs';
import { dispatcherDenial, dispatcherProtocolMessage } from './dispatcher-protocol.mjs';
import { orderDiagnosticMessage } from './order-diagnostics.mjs';
import { hasStartedLine } from './run-receipts.mjs';

export { HANDBACK_TOOL };

export function gateOrder(payload) {
  const transcriptPath = ownTranscriptPath(payload);
  const found = transcriptPath ? readTranscriptOrder(transcriptPath) : null;
  if (!found?.text) {
    // OW-136: the refusal carries its own Action row, so the in-hook denial and the handback both show it.
    return {
      refusal: [
        orderDiagnosticMessage('dispatcher-order-transcript-readable', {
          transcriptPath: transcriptPath || '(none)',
          skippedTypes: found?.skippedTypes ?? [],
          hostVersion: found?.hostVersion ?? null,
        }),
        orderDiagnosticMessage('next-action', { variant: 'dispatcher-transcript-unreadable' }),
      ].join('\n'),
    };
  }
  return canonicalRunCommand(payload.agent_type, found.text);
}

export function runnerOutput(payload) {
  if (payload?.hook_event_name === 'PostToolUse') {
    const output = payload.tool_response?.stdout;
    return typeof output === 'string' && output.length > 0 ? { output, exitCode: 0 } : null;
  }
  if (payload?.hook_event_name !== 'PostToolUseFailure' || typeof payload.error !== 'string'
    || payload.error.length === 0) return null;

  const newline = payload.error.indexOf('\n');
  const firstLine = (newline < 0 ? payload.error : payload.error.slice(0, newline)).replace(/\r$/, '');
  const match = /^Exit code (\d+)$/.exec(firstLine);
  const output = match ? (newline < 0 ? '' : payload.error.slice(newline + 1)) : payload.error;
  return output.length > 0 ? { output, exitCode: match ? Number(match[1]) : null } : null;
}

export function isFinalOutput(output) {
  return !hasStartedLine(output);
}

function denial(message, order) {
  return dispatcherDenial(message, order?.command);
}

function deny(message, order, stateUpdate) {
  const decision = { kind: 'deny', reason: denial(message, order) };
  if (stateUpdate) decision.stateUpdate = stateUpdate;
  return decision;
}

// OW-136: the refusal, with its Action row, must reach the dispatcher that is told to hand back.
function unreadable(order) {
  return [dispatcherProtocolMessage('order-unreadable'), order.refusal].join('\n');
}

function allow(message) {
  return { kind: 'allow', message, stateUpdate: { handback: 'delivered' } };
}

export function decidePreToolUse({ payload, order, state }) {
  const toolName = payload?.tool_name;
  // Once the caller holds the answer, the dispatcher is finished. On 2026-09-23 the real run was started
  // after the handback and wrote into a tree the caller believed settled; a substituted FAIL followed by a
  // late run would repeat exactly that, so nothing — not even the canonical command — runs past delivery.
  if (state?.handback === 'delivered') {
    return deny(dispatcherProtocolMessage('handback-delivered'));
  }
  if (toolName === 'Bash') {
    if (order?.refusal) {
      return deny(unreadable(order), order);
    }
    if (order?.command && sameCommand(payload.tool_input?.command, order.command)
      && payload.tool_input?.run_in_background !== true) return { kind: 'pass' };
    return deny(dispatcherProtocolMessage('canonical-foreground'), order);
  }

  if (toolName === HANDBACK_TOOL) {
    if (order?.refusal) return allow(orderDiagnosticMessage('dispatcher-order-refusal', { refusal: order.refusal }));
    if (typeof state?.runReceiptConflict === 'string' && state.runReceiptConflict.length > 0) {
      return allow(orderDiagnosticMessage('dispatcher-receipt-conflict', {
        runReceipt: state.runReceipt, runReceiptConflict: state.runReceiptConflict,
      }));
    }
    if (typeof state?.runnerOutput === 'string' && state.runnerOutput.length > 0) {
      if (state.runnerFinal) return allow(orderDiagnosticMessage('dispatcher-runner-output',
        { output: state.runnerOutput }));
      return deny(dispatcherProtocolMessage('verdict-pending'), order);
    }

    const attempts = Number.isInteger(state?.handbackAttempts) ? state.handbackAttempts : 0;
    const handbackAttempts = attempts + 1;
    if (handbackAttempts === 1) {
      return deny(dispatcherProtocolMessage('runner-verdict-required'), order,
        { handbackAttempts });
    }
    return {
      kind: 'allow',
      message: orderDiagnosticMessage('dispatcher-did-not-delegate', { command: order.command }),
      stateUpdate: { handbackAttempts, handback: 'delivered' },
    };
  }

  if (order?.refusal) {
    return deny(unreadable(order), order);
  }
  return deny(dispatcherProtocolMessage('canonical-before-handback'), order);
}
