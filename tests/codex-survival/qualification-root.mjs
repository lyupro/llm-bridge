/** OW-098 D57: Own the temporary root of a qualification program started outside npm test. */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeTempTree } from '../temp-tree.mjs';

export function createQualificationRoot(prefix, parent = tmpdir()) {
  // Keep the published record outside the registered trees that the helper sweeps.
  const root = join(parent, `${prefix}${randomUUID()}`);
  mkdirSync(root);

  function makeTree(treePrefix) {
    const previous = process.env.LLM_BRIDGE_TEST_TMP;
    // Expose the root only during synchronous creation so spawned helpers cannot inherit it.
    process.env.LLM_BRIDGE_TEST_TMP = root;
    try {
      return makeTempTree(treePrefix);
    } finally {
      if (previous === undefined) delete process.env.LLM_BRIDGE_TEST_TMP;
      else process.env.LLM_BRIDGE_TEST_TMP = previous;
    }
  }

  return { root, makeTree };
}
