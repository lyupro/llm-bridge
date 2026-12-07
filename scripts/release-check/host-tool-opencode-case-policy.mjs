/**
 * Plan_84's 2026-12-06 ~23:12 journal records these links in the 2.4.5 schema.
 * The ~23:51 advisor run (2026-12-06_235223_plan84-s4c3b-rehearsal-20261206)
 * and 2026-12-07 ~00:38 handoff call for building the policy from witnesses
 * and the case worktree before inspecting the resulting database changes.
 */
import { posix, win32 } from 'node:path';

export const OPENCODE_PRIVATE_TABLES = Object.freeze(['account', 'control_account', 'credential', 'account_state']);
export const OPENCODE_MIGRATION_TABLES = Object.freeze(['migration']);

const sessionTable = 'session_v2';

export function openCodeCasePolicy({ sessionIds, projectWorktree, allowDatabaseChurn }) {
  if (!Array.isArray(sessionIds)) throw new TypeError('sessionIds must be an array');
  const ids = Array.from({ length: sessionIds.length }, (_, index) =>
    Object.getOwnPropertyDescriptor(sessionIds, index)?.value);
  if (!ids.every((id) => typeof id === 'string' && id.length > 0) || new Set(ids).size !== ids.length) {
    throw new TypeError('sessionIds must contain unique non-empty strings');
  }
  if (typeof projectWorktree !== 'string' || projectWorktree.includes('\0') ||
      !(posix.isAbsolute(projectWorktree) ||
        (win32.isAbsolute(projectWorktree) && win32.parse(projectWorktree).root.length > 1))) {
    throw new TypeError('projectWorktree must be an absolute path');
  }
  if (typeof allowDatabaseChurn !== 'boolean') throw new TypeError('allowDatabaseChurn must be a boolean');

  return {
    sessions: { table: sessionTable, ids },
    values: [{ table: 'project', columns: ['worktree'], tuples: [[projectWorktree.replaceAll('\\', '/')]] }],
    children: [
      { table: 'session_message', column: 'session_id', parent: sessionTable },
      // The two schema links can each exist while naming different sessions.
      { table: 'session_part', column: 'message_id', parent: 'session_message',
        consistent: [['session_id', 'session_id']] },
      { table: 'instruction_state', column: 'session_id', parent: sessionTable },
      { table: 'event_sequence', column: 'aggregate_id', parent: sessionTable },
    ],
    // Both instruction maps carry hashes. Space is initialized during seeding, so it gets no rule.
    references: [{ table: 'instruction_blob', from: 'instruction_state',
      column: ['initial_values', 'current_values'], selector: 'json-object-values' }],
    migrationTables: OPENCODE_MIGRATION_TABLES,
    allowDatabaseChurn,
  };
}

export function emptyPolicy() {
  // The next case must start at the previous passing snapshot, including its database files.
  return { sessions: { table: sessionTable, ids: [] }, children: [], migrationTables: [], allowDatabaseChurn: false };
}
