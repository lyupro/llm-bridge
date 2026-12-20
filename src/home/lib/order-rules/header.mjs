/** Plan_79 D4: owns rules for values and placement of task-header labels. */
import { TROUBLESHOOTING_CASES } from '../troubleshooting-cases.mjs';

const dubiousOwnershipCase = TROUBLESHOOTING_CASES.find(({ id }) => id === 'T05');

export const RULES = Object.freeze({
  'order-header-label-shape': Object.freeze({
    data: Object.freeze(['label', 'violation']),
    topic: 'order',
    rule: 'Write header labels at column one with their exact spelling and a non-empty value.',
    message: ({ label, violation }) => {
      if (violation === 'empty') return `header label "${label}" has an empty value`;
      if (violation === 'spelling') return `write the header label exactly as "${label}:"`;
      throw new Error(`unknown order-header-label-shape violation: ${violation}`);
    },
  }),
  'unknown-header-label': Object.freeze({
    data: Object.freeze(['label', 'knownLabels']),
    topic: 'order',
    rule: 'Use only known header labels; an unknown lowercase label after a header line is refused.',
    message: ({ label, knownLabels }) =>
      `unknown header label "${label}"; known labels: ${knownLabels.join(', ')}`,
  }),
  'duplicate-order-label': Object.freeze({
    data: Object.freeze(['label']),
    topic: 'order',
    rule: 'Write each header label at most once, even when the repeated values are identical.',
    message: ({ label }) => `duplicate ${label} label`,
  }),
  'header-metadata-placement': Object.freeze({
    data: Object.freeze(['label', 'violation']),
    topic: 'order',
    rule: 'Put grants and advice only in the header at the top of the task file, with a non-empty value; ' +
      'quote examples with > or reword them inside a sentence, including examples in code fences.',
    message: ({ label, violation }) => {
      const repairHint = `move it into the header at the top of the file, spelled ${label}: <value>; ` +
        'if it is an example, quote it with > or reword it inside a sentence';
      if (violation === 'misplaced') return `misplaced ${label} metadata; ${repairHint}`;
      if (violation === 'empty') return `${label} value must be non-empty and single line; ${repairHint}`;
      throw new Error(`unknown header-metadata-placement violation: ${violation}`);
    },
  }),
  'header-blank-line': Object.freeze({
    data: Object.freeze([]),
    topic: 'order',
    rule: 'Separate the last header line from the body with a blank line.',
    message: () => 'Put an empty line between the last header line and the body.',
  }),
  'changeset-value': Object.freeze({
    data: Object.freeze(['value']),
    topic: 'order',
    rule: 'Use uncommitted (default), base:<name> or commit:<id> without whitespace.',
    message: ({ value }) => `must be uncommitted, base:<name> or commit:<id> with a non-empty name or id and no whitespace; got ${JSON.stringify(value)}`,
  }),
  'effort-value': Object.freeze({
    data: Object.freeze(['value']),
    topic: 'order',
    rule: 'When effort is present, use a non-empty single word with no whitespace.',
    message: ({ value }) =>
      `must be a non-empty single word with no whitespace; got ${JSON.stringify(value)}`,
  }),
  'mcp-names': Object.freeze({
    data: Object.freeze([]),
    topic: 'order',
    rule: 'When mcp is present, list exact personal MCP server names separated by commas, without empty names, duplicates or control characters.',
    message: () => 'mcp must list comma-separated server names without empty names, duplicates or control characters.',
  }),
  'run-slug': Object.freeze({
    data: Object.freeze(['value']),
    topic: 'order',
    rule: 'The slug, or order id when slug is absent or empty, must contain a letter or digit ' +
      'after replacing characters outside A-Z, a-z, 0-9, dot, underscore and hyphen with hyphens.',
    message: ({ value }) =>
      `produces an unusable run folder name after sanitization: ${JSON.stringify(value)} must contain a letter or digit.`,
  }),
  'repository-path': Object.freeze({
    data: Object.freeze(['violation', 'value', 'segment', 'context', 'label']),
    topic: 'order',
    rule: 'When repository is present, use an absolute path to an existing directory; ' +
      'no path segment other than . or .. may end in a dot or a space, which Windows strips.',
    message: ({ violation, value, segment, context, label, reason }) => {
      if (context === 'task-input') {
        return `${label} ${reason}\nThe run folder was not created; quota was not spent.`;
      }
      if (context !== undefined) throw new Error(`unknown repository-path context: ${context}`);
      if (violation === 'relative') {
        return `must be an absolute path to the repository; got ${JSON.stringify(value)}.`;
      }
      if (violation === 'altered-segment') {
        return `has a path segment ending in a dot or a space (${JSON.stringify(segment)}), which Windows strips; ` +
          `got ${JSON.stringify(value)}.`;
      }
      if (violation === 'not-directory') {
        return `must name an existing directory; ${JSON.stringify(value)} is not one.`;
      }
      throw new Error(`unknown repository-path violation: ${violation}`);
    },
  }),
  'decisions-path': Object.freeze({
    data: Object.freeze(['violation', 'value', 'context', 'label']),
    topic: 'order',
    rule: 'When decisions is present, give one repository-relative path to an existing readable ledger file ' +
      'inside the repository: no absolute or drive-relative path, `..`, glob, list or line address.',
    message: ({ violation, value, context, label, reason }) => {
      if (context === 'task-input') {
        return `${label} ${reason}\nThe run folder was not created; quota was not spent.`;
      }
      if (context !== undefined) throw new Error(`unknown decisions-path context: ${context}`);
      if (violation === 'absolute') {
        return `must name exactly one repository-relative file path; absolute paths are not allowed; got ${JSON.stringify(value)}.`;
      }
      if (violation === 'drive-relative') {
        return `must name exactly one repository-relative file path; drive-relative paths are not allowed; got ${JSON.stringify(value)}.`;
      }
      if (violation === 'parent-segment') {
        return `must name exactly one repository-relative file path without parent segments (..); got ${JSON.stringify(value)}.`;
      }
      if (violation === 'glob') {
        return `must name exactly one repository-relative file path without globs; got ${JSON.stringify(value)}.`;
      }
      if (violation === 'list') {
        return `must name exactly one repository-relative file path without lists or whitespace; got ${JSON.stringify(value)}.`;
      }
      if (violation === 'line-address') {
        return `must name exactly one repository-relative file path without line addresses or colons; got ${JSON.stringify(value)}.`;
      }
      if (violation === 'shape') {
        return `must name exactly one repository-relative file path with forward slashes, without parent segments, ` +
          `globs, lists or line addresses; got ${JSON.stringify(value)}.`;
      }
      if (violation === 'not-file') {
        return `must name a regular readable file; got ${JSON.stringify(value)}.`;
      }
      if (violation === 'unreadable') {
        return `must name an existing regular readable file; got ${JSON.stringify(value)}.`;
      }
      if (violation === 'outside-repository') {
        return `must stay inside the repository, both lexically and after resolving links; got ${JSON.stringify(value)}.`;
      }
      throw new Error(`unknown decisions-path violation: ${violation}`);
    },
  }),
  'repository-source': Object.freeze({
    data: Object.freeze(['violation', 'taskFile', 'taskFileRoot', 'labelRepo', 'error', 'context', 'label', 'run', 'runRepo',
      'checkout', 'owner', 'user']),
    topic: 'order',
    rule: 'The repository is the git worktree that owns the task file; a repository label must name that same ' +
      'worktree, and stdin or a task file outside git requires the label.',
    message: ({ violation, taskFile, taskFileRoot, labelRepo, error, context, label, run, runRepo, checkout, owner, user }) => {
      let reason;
      if (violation === 'mismatch') {
        reason = `task file worktree ${JSON.stringify(taskFileRoot)} does not match repository label ` +
          `${JSON.stringify(labelRepo)}; fix the label or move the task file.`;
      } else if (violation === 'label-required') {
        reason = `${JSON.stringify(taskFile ?? 'stdin')} requires a repository label; add repository: <absolute path>.`;
      } else if (violation === 'discovery-failed') {
        reason = `repository discovery failed: ${JSON.stringify(error)}.`;
      } else if (violation === 'dubious-ownership') {
        const evidence = (value) => value === null ? 'unknown' : JSON.stringify(value);
        reason = `Git refused the repository as dubious ownership: checkout ${evidence(checkout)} is owned by ${evidence(owner)}, ` +
          `but Git ran as ${evidence(user)}; the bridge never changes Git trust; ` +
          `see \`llm-bridge guidance troubleshooting\`, case ${dubiousOwnershipCase.id}.`;
      } else if (violation === 'grant-mismatch') {
        reason = `the named run ${JSON.stringify(run)} was recorded for repository ${JSON.stringify(runRepo)}, ` +
          `but this task file belongs to ${JSON.stringify(taskFileRoot)}; a grant cannot move an order to another ` +
          "repository — run the order from a task file in the run's repository or use a new order id.";
      } else {
        throw new Error(`unknown repository-source violation: ${violation}`);
      }
      if (context === 'task-input') {
        return `${label} ${reason}\nThe run folder was not created; quota was not spent.`;
      }
      if (context !== undefined) throw new Error(`unknown repository-source context: ${context}`);
      return reason;
    },
  }),
  'agent-accepted-labels': Object.freeze({
    data: Object.freeze(['label', 'agent']),
    topic: 'order',
    rule: 'Use only the header labels accepted by the agent assigned to this order.',
    message: ({ label, agent }) => `label "${label}" is not accepted by ${agent}`,
  }),
  'order-value-placeholder': Object.freeze({
    data: Object.freeze(['label']),
    topic: 'order',
    rule: 'Replace placeholder header values with the actual values assigned to this order.',
    message: ({ label }) => `label "${label}" is still a placeholder`,
  }),
  'header-shell-safety': Object.freeze({
    data: Object.freeze(['labelName', 'sequence']),
    topic: 'order',
    rule: 'Keep header values short and free of forbidden shell sequences; put free text in the task file body.',
    message: ({ labelName, sequence }) =>
      `${labelName} contains forbidden shell sequence ${JSON.stringify(sequence)}; ` +
      'put free text in the task file body and keep header values short',
  }),
  'build-existing-scope-required': Object.freeze({
    data: Object.freeze(['labelName', 'newLabelName']),
    topic: 'order',
    rule: 'For codex-build, declare at least one existing path pattern in scope; scope new does not replace it.',
    message: ({ labelName, newLabelName }) =>
      `${labelName} is required for codex-build: declare at least one existing path pattern; ` +
      `${newLabelName} does not replace it.`,
  }),
  'required-order-labels': Object.freeze({
    data: Object.freeze(['label', 'example']),
    topic: 'order',
    rule: 'Include every required header label for the assigned agent, using its example as a guide.',
    message: ({ label, example }) =>
      `missing required header label "${label}:"; example: ${label}: ${example}`,
  }),
  'scope-pattern-shape': Object.freeze({
    data: Object.freeze(['violation', 'part', 'pattern']),
    topic: 'order',
    rule: 'Write scope and scope new as repository-relative file patterns with forward slashes, ' +
      'no line breaks, parent-directory segments or service directories; name a file or use a glob for a directory.',
    message: ({ violation, part, pattern }) => {
      if (part !== 'reason' && part !== 'action') throw new Error(`unknown scope-pattern-shape part: ${part}`);
      if (violation === 'line-break') return part === 'reason'
        ? 'contains a newline or carriage return'
        : 'use a glob instead of a literal path containing a line break';
      if (violation === 'absolute') return part === 'reason'
        ? 'is an absolute or drive-qualified path'
        : 'use a path relative to the repository root with forward slashes';
      if (violation === 'backslash') return part === 'reason'
        ? 'uses backslash separators'
        : 'replace backslashes with forward slashes';
      if (violation === 'parent-directory') return part === 'reason'
        ? 'contains a parent-directory (..) segment'
        : 'remove the .. segment and keep the path relative to the repository root';
      if (violation === 'service-directory') return part === 'reason'
        ? 'lies inside a service directory that no scope can authorise'
        : 'name the file outside the service directory, or make that edit yourself';
      if (violation === 'directory' || violation === 'new-directory') {
        if (part === 'reason') return 'names a directory rather than a file';
        if (violation === 'directory') {
          return `write ${pattern.replace(/\/$/, '')}/** for everything inside it, or name the file itself`;
        }
        return `write ${pattern}/** if it is a directory, or declare the new file by its own name with an extension; a new extensionless file is declared through its directory`;
      }
      throw new Error(`unknown scope-pattern-shape violation: ${violation}`);
    },
  }),
  'scope-pattern-match': Object.freeze({
    data: Object.freeze(['violation', 'part', 'repoRoot', 'labelName', 'message']),
    topic: 'order',
    rule: 'Each ordinary scope pattern must parse and match an existing repository path; ' +
      'start from the git repository root, use UTF-8 file names, and use scope new only for patterns with no existing file on disk.',
    message: ({ violation, part, repoRoot, labelName, message }) => {
      if (part !== 'reason' && part !== 'action') throw new Error(`unknown scope-pattern-match part: ${part}`);
      if (violation === 'missing') return part === 'reason'
        ? 'does not match any existing path in the repository'
        : `correct the pattern or declare an intentionally new path with ${labelName}`;
      if (violation === 'existing') {
        if (!message || (!labelName && labelName !== null)) {
          throw new TypeError('existing scope match requires a path and scope label');
        }
        if (part === 'reason') return `matches existing path ${JSON.stringify(message)}`;
        return labelName === null
          ? 'narrow the new-file pattern to exclude the protected service directory, which delegated builds cannot edit'
          : `move the existing file to ${labelName} and narrow the new-file pattern to exclude it`;
      }
      if (violation === 'not-repository') return part === 'reason'
        ? `does not match any existing path under ${repoRoot}; ` +
          'git could not list that folder as a repository, so it was walked instead'
        : `start the run from the repository root (cd into it, or pass ${labelName} <repository root>); ` +
          'if this folder is the intended one, correct the pattern';
      if (violation === 'invalid-glob') return part === 'reason'
        ? `could not parse the pattern: ${message}`
        : 'correct the pattern and retry';
      if (violation === 'non-utf8') return part === 'reason'
        ? message
        : 'rename the non-UTF-8 file using a UTF-8 file name and retry';
      throw new Error(`unknown scope-pattern-match violation: ${violation}`);
    },
  }),
  'run-phase-required': Object.freeze({
    data: Object.freeze(['violation', 'phaseLabel', 'phase', 'agent', 'names']),
    topic: 'order',
    rule: 'Declare an allowed phase for the assigned agent; phase may be omitted only when default is its sole phase.',
    message: ({ violation, phaseLabel, phase, agent, names }) => {
      let reason;
      if (violation === 'missing') reason = `${phaseLabel} is required`;
      else if (violation === 'undeclared') reason = `undeclared ${phaseLabel} ${JSON.stringify(phase)}`;
      else throw new Error(`unknown run-phase-required violation: ${violation}`);
      return `${reason} for ${agent}. Fix: pass ${phaseLabel} <name>; allowed phases: ${names.join(', ')}.`;
    },
  }),
  'order-id-owner': Object.freeze({
    data: Object.freeze(['violation', 'orderId', 'ownerDir', 'slug', 'startedAt', 'hashScheme', 'labelName', 'runDecisions', 'orderDecisions']),
    topic: 'order',
    rule: 'Use a new order id for a new task, or a continue, retry or resume grant for another pass of an owned order.',
    message: ({ violation, orderId, ownerDir, slug, startedAt, hashScheme, labelName, runDecisions, orderDecisions }) => {
      if (violation === 'ledger-changed') {
        return `Order id collision: ${JSON.stringify(String(orderId ?? ''))} already belongs to run folder ${ownerDir} ` +
          `with decisions ledger ${JSON.stringify(runDecisions)}; this order names ${JSON.stringify(orderDecisions)}. ` +
          'A different ledger needs a new order id.';
      }
      const identity = `Order id collision: ${JSON.stringify(String(orderId ?? ''))} already belongs to run folder ${ownerDir} ` +
        `(slug ${slug}, started_at ${startedAt})`;
      if (violation === 'predates-hash-scheme' || violation === 'arbitration-predates-hash-scheme') {
        return `${identity}, recorded before the task header (hash scheme ${hashScheme}), so its task cannot be compared. ` +
          `Its answer is already on disk in that folder (llm-bridge read "${ownerDir}"). ` +
          (violation === 'arbitration-predates-hash-scheme'
            ? 'A changed arbitration brief needs a new order id.'
            : 'Another pass of that order needs a continue:, retry: or resume: header line; a new task needs a new order id.');
      }
      if (violation === 'arbitration-brief-changed') {
        return `${identity} with a different arbitration brief. A changed brief needs a new order id (${labelName}).`;
      }
      if (violation === 'different-task') {
        return `${identity} with a different task. Use a new order id (${labelName}), or a continue:, retry: or resume: header line ` +
          'if this is another pass of that order.';
      }
      throw new Error(`unknown order-id-owner violation: ${violation}`);
    },
  }),
  'scope-pattern-refusal': Object.freeze({
    data: Object.freeze(['pattern']),
    topic: 'order',
    rule: 'Correct the refused scope pattern using its scope-check reason and action before starting a run.',
    message: ({ pattern, reason, action }) =>
      `pattern ${JSON.stringify(pattern)} refused: ${reason}. Fix: ${action}.`,
  }),
});
