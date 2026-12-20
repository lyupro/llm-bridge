/**
 * Freezes the writes that predate Plan_65 B1b so each new write or stale exception is visible.
 * Home entries name their registered artifact and the Plan_65 order that removes the exception.
 */
const outside = (module, sink, count, reason) => ({ module, sink, count, kind: 'outside-home', reason });

// Registered writes pass through the home writer and need no raw-write exception.
export const LAUNCH_ADMISSION_HOME_WRITES = Object.freeze({
  module: 'src/home/lib/launch-admission-store.mjs',
  artifact: 'launch-admission',
  sinks: Object.freeze({
    'writer.mkdir': 1, // Creates the registered admission directory.
    'writer.open': 2, // Exclusively creates a record or opens an existing one for spending.
    'handle.write': 1, // Shared by full-record issuance and in-place receipt spending.
    'handle.sync': 1, // Flushes both writes on the descriptor returned by the writer.
  }),
});

// OW-098 D39: marker and record publication share the registered atomic writer operations.
export const OCCUPANCY_HOME_WRITES = Object.freeze({
  module: 'src/home/lib/atomic-json.mjs',
  artifact: 'occupancy',
  sinks: Object.freeze({
    'writer.mkdirSync': 1, // Ensures the registered root exists.
    'writer.openSync': 1, // Exclusively creates a registered temporary.
    'writer.renameSync': 1, // Publishes the marker or record.
    'writer.unlinkSync': 1, // Cleans up an owned temporary on failure.
  }),
});

// OW-098 D46: account repair alone may create the registered occupancy directory.
export const OCCUPANCY_REPAIR_HOME_WRITES = Object.freeze({
  module: 'src/home/lib/occupancy-repair.mjs',
  artifact: 'occupancy',
  sinks: Object.freeze({ 'writer.mkdirSync': 1 }),
});

export const SANDBOX_SETUP_TRANSACTION_HOME_WRITES = Object.freeze({
  module: 'src/home/lib/runner/sandbox-setup-transaction.mjs',
  artifact: 'sandbox-setup',
  sinks: Object.freeze({
    writeHomeJsonAtomic: 1, // Replaces the shared record through the account-root writer.
  }),
});

export const SANDBOX_SETUP_REMOVAL_HOME_WRITES = Object.freeze({
  module: 'cli/sandbox-setup-removal.mjs',
  artifact: 'sandbox-setup',
  sinks: Object.freeze({
    'writer.unlink': 1, // Unlinks consented records and temporaries under their setup lock.
    'writer.rmdir': 1, // Removes the account folder only if it is empty.
  }),
});

export const HOME_WRITE_INVENTORY = Object.freeze([
  outside('cli/copy.mjs', 'mkdir', 1, 'Raw route of the planned-file copier, taken only after writer.assertOutside proves the target is beyond the home (Claude host files, Codex rules).'),
  outside('cli/copy.mjs', 'rename', 1, 'Raw route of the planned-file copier, taken only after writer.assertOutside proves the target is beyond the home (Claude host files, Codex rules).'),
  outside('cli/copy.mjs', 'rm', 1, 'Raw route of the planned-file copier, taken only after writer.assertOutside proves the target is beyond the home (Claude host files, Codex rules).'),
  outside('cli/copy.mjs', 'writeFile', 1, 'Raw route of the planned-file copier, taken only after writer.assertOutside proves the target is beyond the home (Claude host files, Codex rules).'),
  outside('cli/probe-contract.mjs', 'mkdir', 1, 'Creates the throwaway probe rig root.'),
  outside('cli/probe-contract.mjs', 'mkdtemp', 1, 'Creates a unique throwaway probe rig.'),
  outside('cli/probe-contract.mjs', 'rm', 1, 'Removes the throwaway probe rig after the contract probe.'),
  outside('cli/probe-rig.mjs', 'literal:appendFileSync', 2, 'Source text of the probe hook, written into and run only inside the throwaway probe rig.'),
  outside('cli/probe-rig.mjs', 'mkdir', 2, 'Creates hook and agent directories inside the throwaway probe rig.'),
  outside('cli/probe-rig.mjs', 'writeFile', 3, 'Writes hook, agent, and settings fixtures inside the throwaway probe rig.'),
  outside('cli/prune.mjs', 'rmSync', 1, 'Deletes the explicitly selected run or archived transport target.'),
  outside('cli/report-destination.mjs', 'mkdirSync', 1, 'Creates missing report destination parents inside the recorded repository for OW-097 D1 and OW-142 D3.'),
  outside('cli/runs-move-copy.mjs', 'mkdirSync', 1, 'Recreates run folders inside the staging copy this command created (Plan_77 B5a/F1); run records are operator data outside the home writer.'),
  outside('cli/runs-move-copy.mjs', 'copyFileSync', 1, 'Copies the run store into the runs folder and removes only the copy it created when verification fails (Plan_77 B5a); run records are operator data outside the home writer.'),
  outside('cli/runs-move-copy.mjs', 'rmSync', 1, 'Copies the run store into the runs folder and removes only the copy it created when verification fails (Plan_77 B5a); run records are operator data outside the home writer.'),
  outside('cli/runs-move-copy.mjs', 'openSync', 1, 'Copies the run store into the runs folder and removes only the copy it created when verification fails (Plan_77 B5a); run records are operator data outside the home writer.'),
  outside('cli/runs-move-history.mjs', 'mkdtempSync', 1, 'Creates a temporary history clone in the system temp folder, keeping the source repository untouched (Plan_77 D4/B5b).'),
  outside('cli/runs-move-history.mjs', 'rmSync', 2, 'Removes the temporary history clone in the system temp folder and metadata this import created on failure (Plan_77 D4/B5b).'),
  outside('cli/runs-move.mjs', 'mkdirSync', 2, 'Creates the home parent and the exclusive staging folder of this process for the run store copy (Plan_77 F1).'),
  outside('cli/runs-move.mjs', 'rmSync', 3, 'Removes only the staging folder this command created, or the store it just renamed into place when the move record fails (Plan_77 F1).'),
  outside('cli/runs-move.mjs', 'rmdirSync', 1, 'Removes an empty pre-existing runs folder non-recursively before publishing the staging copy (Plan_77 F1).'),
  outside('cli/runs-move.mjs', 'renameSync', 1, 'Publishes the verified staging copy as the runs folder (Plan_77 F1).'),
  outside('cli/runs-move-remove.mjs', 'rmSync', 1, 'Removes the isolated old run store after the operator agrees and every file in it is proven identical in the new store (Plan_77 D3/B5c/F1).'),
  outside('cli/runs-move-remove.mjs', 'renameSync', 2, 'Isolates the old run store before the last comparison and restores it when a difference appears (Plan_77 F1).'),
  outside('cli/remove-layout.mjs', 'rmdir', 1, 'Removes empty host package directories (agents, commands, their legacy layout); home folders go through the adapter (Plan_65 B15b2).'),
  outside('cli/rules-dir-lock.mjs', 'mkdir', 1, 'Creates the Codex rules directory only after writer.assertOutside, so its physical lock can be acquired (Plan_83 D2 / OW-086).'),
  outside('cli/rules-dir-lock.mjs', 'unlink', 1, 'Removes only this holder\'s rules lock after writer.assertOutside and a file-identity check (Plan_83 D2 / OW-086).'),
  outside('cli/rules-lock-recovery.mjs', 'open', 1, 'Exclusively creates the rules clear gate only after writer.assertOutside (Plan_83 D3 / Plan_65 A5/D11).'),
  outside('cli/rules-lock-recovery.mjs', 'unlink', 1, 'Removes the rules lock or clear gate only after writer.assertOutside and shared recovery policy checks (Plan_83 D3 / Plan_65 A5/D8/D11).'),
  outside('cli/rules-owners.mjs', 'rename', 1, 'Publishes the shared host rules ownership registry.'),
  outside('cli/rules-owners.mjs', 'rm', 3, 'Removes a failed temporary copy or an empty rules ownership registry, including confirmed retirement (Plan_83 D7).'),
  outside('cli/rules-owners.mjs', 'withOutsideFileLock', 1, 'Locks the shared registry under the host Codex rules directory.'),
  outside('cli/rules-owners.mjs', 'writeFile', 1, 'Writes a temporary shared host rules ownership registry.'),
  outside('cli/settings-merge.mjs', 'mkdir', 1, 'Creates the host settings.json parent directory.'),
  outside('cli/settings-merge.mjs', 'rename', 1, 'Atomically publishes the host settings.json update.'),
  outside('cli/settings-merge.mjs', 'rm', 1, 'Removes a failed temporary host settings.json update.'),
  outside('cli/settings-merge.mjs', 'writeFile', 2, 'Writes the host settings.json backup and temporary replacement.'),
  outside('cli/record-removal.mjs', 'rm', 1, 'Raw removal taken only after writer.assertOutside proves the target is beyond the home (Claude host files, Codex rules, legacy records, logs and migrated seeds).'),
  outside('src/home/lib/atomic-json.mjs', 'mkdirSync', 1, 'Creates run artifact parents for atomic JSON records (OW-067), report.md (OW-097 D4), and probes.md (OW-143 D2).'),
  outside('src/home/lib/atomic-json.mjs', 'openSync', 2, 'Exclusively creates run artifact temporaries for JSON records (OW-067), report.md (OW-097 D4), and probes.md (OW-143 D2). The shared read-only directory open flushes a completed replacement on non-Windows platforms.'),
  outside('src/home/lib/atomic-json.mjs', 'renameSync', 1, 'Publishes atomic run records (OW-067), including arbiter-input.json, report.md (OW-097 D4 and OW-142 D2), probes.md (OW-143 D2), the initial attempt-owner.json (OW-098 7.4j), and .live-catalog.json at the runs root (OW-116 S3c).'),
  outside('src/home/lib/atomic-json.mjs', 'unlinkSync', 1, 'Removes only the owned temporary after a failed run record (OW-067), report.md (OW-097 D4), or probes.md (OW-143 D2) publication.'),
  outside('src/home/lib/config-edit.mjs', 'rmdir', 1, 'Removes empty ancestors of the home root that this edit created, above the home.'),
  outside('src/home/lib/kernel-file-lock.mjs', 'openSync', 1, 'Creates the stable Darwin attempt lock file inside the run folder (OW-098 D28).'),
  outside('src/home/lib/file-lock.mjs', 'mkdir', 1, 'Raw route of the lock, taken only after writer.assertOutside proves the lock is beyond the home (Codex rules registry).'),
  outside('src/home/lib/file-lock.mjs', 'open', 2, 'Exclusive outside-home opens for the Codex rules registry and non-stealing rules lock, checked by writer.assertOutside (Plan_83 D2 / Plan_65 A5 / OW-086).'),
  outside('src/home/lib/file-lock.mjs', 'rm', 1, 'Raw route of the lock, taken only after writer.assertOutside proves the lock is beyond the home (Codex rules registry).'),
  outside('src/home/lib/heartbeat.mjs', 'writeFileSync', 1, 'Heartbeat stamp inside a run folder under the runs root.'),
  outside('src/home/lib/dispatcher-order-reader.mjs', 'openSync', 1, 'Read-only open with the r flag, reading at most 1 MiB from the start of a dispatcher transcript to find its order (OW-136).'),
  outside('src/home/lib/host-version.mjs', 'open', 1, 'Read-only open of a run transcript tail with the r flag.'),
  outside('src/home/lib/load-witness.mjs', 'openSync', 1, 'Read-only open with the r flag, reading at most the shared core byte ceiling plus one sentinel byte (Plan_64 D15 / review B8); all witness state writes use the registered load-witness artifact.'),
  outside('src/home/lib/occupancy-mutation.mjs', 'open', 1, 'Read-only open of the occupancy store directory with the r flag; D45 R7 compares its fstat with lstat around each publication (OW-098 D46).'),
  outside('src/home/lib/order-text-record.mjs', 'mkdirSync', 2, 'Plan_79 D5/D6/D9 creates the outgoing/parameter journal under LLM_BRIDGE_TEST_TMP and, only on journal failure, its sibling fault directory outside the throwaway root.'),
  outside('src/home/lib/order-text-record.mjs', 'appendFileSync', 2, 'Plan_79 D5/D6/D9 appends outgoing/parameter violations under LLM_BRIDGE_TEST_TMP and, only on journal failure, the same entries plus the error to a sibling fault marker.'),
  outside('src/home/lib/publish-once.mjs', 'openSync', 1, 'Exclusively stages run evidence in a registered attempt directory (OW-098 D19) or a report beside its checked project destination (OW-142 D2 and D3).'),
  outside('src/home/lib/publish-once.mjs', 'linkSync', 1, 'Publishes staged run evidence or a project report only if the destination does not exist (OW-098 D19 and OW-142 D2 and D3).'),
  outside('src/home/lib/publish-once.mjs', 'unlinkSync', 1, 'Removes only the staging file owned by the run evidence or report publisher (OW-098 D19 and OW-142 D2).'),
  outside('src/home/lib/run-codex.mjs', 'appendFileSync', 1, 'Appends a crash diagnostic to stderr.log inside a run folder.'),
  outside('src/home/lib/retention.mjs', 'fs-binding-escape', 1, 'The injected filesystem falls back to fs while cleaning run folders under the runs root, which is operator data outside the home writer even when it is runs/ of the home (Plan_77).'),
  outside('src/home/lib/retention.mjs', 'unlinkSync', 1, 'Removes transport files inside run folders under the runs root, which is operator data outside the home writer even when it is runs/ of the home (Plan_77).'),
  outside('src/home/lib/runner/sandbox-diagnosis.mjs', 'openSync', 1, 'Read-only open with the r flag, reading a bounded tail of the Codex sandbox log under CODEX_HOME (Plan_78 B1).'),
  outside('src/home/lib/runner/sandbox-setup-transaction.mjs', 'openSync', 1, 'Read-only open with the r flag for the bounded shared sandbox setup record read (OW-134 D5).'),
  outside('src/home/lib/runner/git-state.mjs', 'openSync', 1, 'Read-only open with the r flag, hashing an untracked file of the worked repository in chunks (Plan_73 B4b).'),
  outside('src/home/lib/runner/build-evidence.mjs', 'writeFileSync', 13, 'Writes the before and after tree evidence of a build run, including scope-ignored.txt, plus flags.txt, flags-coverage.txt and encoding.json inside a run folder.'),
  outside('src/home/lib/runner/codex-cmd.mjs', 'createWriteStream', 2, 'Appends stderr.log and events.jsonl inside a run folder.'),
  outside('src/home/lib/runner/stdout-arrivals.mjs', 'createWriteStream', 1, 'Appends stdout-arrivals.jsonl inside a run folder.'),
  outside('src/home/lib/runner/resume-launch.mjs', 'writeFileSync', 3, 'Writes frozen inputs, the continuation prompt and the orchestrator\'s resume note inside a resume run folder (Plan_80 E14/D2).'),
  outside('src/home/lib/runner/recovery-launch.mjs', 'writeFileSync', 1, 'Copies the parent env.json bytes inside a continuation run folder (Plan_80 E17).'),
  outside('src/home/lib/runner/flag-baseline.mjs', 'appendFileSync', 1, 'Appends an OW-108 warning to stderr.log for a failed removal inside a run folder.'),
  outside('src/home/lib/runner/flag-baseline.mjs', 'mkdirSync', 1, 'Creates the start-content copy folder inside a run folder (Plan_60 D3a).'),
  outside('src/home/lib/runner/flag-baseline.mjs', 'rmSync', 1, 'Removes the start-content copies inside a run folder after the flag scan; the manifest stays.'),
  outside('src/home/lib/runner/flag-baseline.mjs', 'unlinkSync', 1,
    'Removes a temporary HEAD-content file immediately after its flag comparison.'),
  outside('src/home/lib/runner/flag-baseline.mjs', 'writeFileSync', 2, 'Writes start-content copies and the flag baseline manifest inside a run folder.'),
  outside('src/home/lib/runner/flag-scan.mjs', 'mkdirSync', 1,
    'Creates the temporary HEAD-content folder inside a run folder (Plan_60 D3a).'),
  outside('src/home/lib/runner/flag-scan.mjs', 'writeFileSync', 1,
    'Writes temporary HEAD bytes inside a run folder for the added-line flag comparison.'),
  outside('src/home/lib/runner/launcher.mjs', 'writeFileSync', 1, 'Writes the launch snapshot artifacts into a run folder.'),
  outside('src/home/lib/runner/project-dir.mjs', 'mkdirSync', 2, 'Creates the runs root and a project folder under the runs root.'),
  outside('src/home/lib/runner/project-dir.mjs', 'writeFileSync', 1, 'Writes the project ownership marker under the runs root.'),
  outside('src/home/lib/runner/run-autocommit.mjs', 'appendFileSync', 1, 'Appends an autocommit failure line to stderr.log inside the run folder (Plan_77 B6).'),
  outside('src/home/lib/runner/run-dir.mjs', 'mkdirSync', 2, 'Creates project and run folders under the runs root.'),
  outside('src/home/lib/runner/evidence-conflict.mjs', 'appendFileSync', 1, 'OW-098 D33 appends delivery witness conflict diagnostics to stderr.log inside the run folder.'),
  outside('src/home/lib/runner/delivery-integrity.mjs', 'appendFileSync', 1, 'OW-098 D33 appends delivery diagnostic publication failures and unreadable thread notes to stderr.log inside the run folder.'),
  outside('src/home/lib/runner/send-evidence.mjs', 'appendFileSync', 1, 'Appends send-evidence publication diagnostics to stderr.log inside the run folder (OW-098 D29).'),
  outside('src/home/lib/runner/settlement-capability.mjs', 'openSync', 1, 'Exclusively creates the OW-098 D23 probe file inside the reserved run folder.'),
  outside('src/home/lib/runner/settlement-capability.mjs', 'linkSync', 1, 'Creates the OW-098 D23 hard-link probe destination inside the same run folder.'),
  outside('src/home/lib/runner/settlement-capability.mjs', 'unlinkSync', 2, 'Removes the OW-098 D23 probe source and the destination this probe linked.'),
  outside('src/home/lib/runner/worker-order.mjs', 'writeFileSync', 1, 'Writes worker.json inside a run folder.'),
  outside('src/home/lib/runner/worker.mjs', 'writeFileSync', 1, 'Extracts legacy report.md for builds, non-OK scouts, and accepted operator stops (OW-142 D2).'),
].map((entry) => Object.freeze(entry)));
