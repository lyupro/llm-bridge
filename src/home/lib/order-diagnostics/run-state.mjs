/** Plan_79 D4: owns diagnostics for the run's state at refusal. */
export const DIAGNOSTICS = Object.freeze({
  'run-not-created': Object.freeze({
    data: Object.freeze([]),
    category: 'run-state',
    message: () => 'The run folder was not created; quota was not spent.',
  }),
  'delivery-origin-conflict': Object.freeze({
    data: Object.freeze([]),
    category: 'run-state',
    message: () => 'Conflicting delivery-origin.json in the resume attempt. Codex was not started.',
  }),
  'advise-scope-result-readable': Object.freeze({
    data: Object.freeze(['scopeFile', 'message']),
    category: 'run-state',
    message: ({ scopeFile, message }) => `Cannot read advise scope result at ${scopeFile}: ${message}`,
  }),
  'advise-scope-result-shape': Object.freeze({
    data: Object.freeze(['scopeFile']),
    category: 'run-state',
    message: ({ scopeFile }) =>
      `Malformed advise scope result at ${scopeFile}: expected predicted_risks and missing_paths arrays.`,
  }),
  'repository-detached-after-abandoned-run': Object.freeze({
    data: Object.freeze(['run', 'branch']),
    category: 'run-state',
    message: ({ run, branch }) =>
      `repository is detached after abandoned run ${run}, which recorded branch ${branch}. ` +
      `Return with: git checkout ${branch}. No run folder was created and no quota was spent.`,
  }),
  'codex-not-started': Object.freeze({
    data: Object.freeze([]),
    category: 'run-state',
    message: () => 'Codex was not started; quota was not spent',
  }),
  'dispatcher-order-transcript-readable': Object.freeze({
    data: Object.freeze(['transcriptPath', 'skippedTypes', 'hostVersion']),
    category: 'run-state',
    // OW-136: the skipped record types and the host version are what a 2026-12-15 style host change shows first.
    message: ({ transcriptPath, skippedTypes, hostVersion }) =>
      `the order could not be read from the agent transcript ${transcriptPath}`
      + (Array.isArray(skippedTypes) && skippedTypes.length > 0
        ? `; records skipped before the first message: ${skippedTypes.join(', ')}` : '')
      + (typeof hostVersion === 'string' && hostVersion.length > 0 ? `; host version ${hostVersion}` : ''),
  }),
  'dispatcher-order-refusal': Object.freeze({
    data: Object.freeze([]),
    category: 'run-state',
    message: ({ refusal }) => `FAIL — dispatcher gate: ${refusal}`,
  }),
  'dispatcher-receipt-conflict': Object.freeze({
    data: Object.freeze(['runReceipt', 'runReceiptConflict']),
    category: 'run-state',
    message: ({ runReceipt, runReceiptConflict }) =>
      'FAIL — dispatcher gate: the runner reported two different run folders for one dispatcher: ' +
      `${runReceipt} and ${runReceiptConflict}; the answer is not delivered.`,
  }),
  'dispatcher-did-not-delegate': Object.freeze({
    data: Object.freeze(['command']),
    category: 'run-state',
    message: ({ command }) => 'FAIL — dispatcher did not delegate: it handed back without running `' + command + '`',
  }),
  'dispatcher-runner-output': Object.freeze({
    data: Object.freeze(['output']),
    category: 'run-state',
    message: ({ output }) => output,
  }),
});
