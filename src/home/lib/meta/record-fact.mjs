/** Preserves record evidence that a nullable JSON read would discard. */
import { readJsonFileSync } from '../json-file.mjs';

export function readRecordFact(file) {
  let value;
  try {
    value = readJsonFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return Object.freeze({ kind: 'absent' });
    }
    if (error.cause instanceof SyntaxError) {
      return Object.freeze({ kind: 'invalid' });
    }
    return Object.freeze({ kind: 'unreadable' });
  }

  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return Object.freeze({ kind: 'invalid' });
  }
  return Object.freeze({ kind: 'present', value });
}
