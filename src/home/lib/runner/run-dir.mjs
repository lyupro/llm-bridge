/** Names and reserves run folders under the runs root without ever reusing a folder. */
import fs from 'node:fs';
import path from 'node:path';

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return [
    [d.getFullYear(), p(d.getMonth() + 1), p(d.getDate())].join('-'),
    [p(d.getHours()), p(d.getMinutes()), p(d.getSeconds())].join(''),
  ].join('_');
};

/**
 * Never reuse a run folder. Two runs with the same slug inside the same second would
 * otherwise overwrite each other's task.md, log and result — and a status could then be
 * computed from another run's artifacts.
 */
export function makeRunDir(base) {
  fs.mkdirSync(path.dirname(base), { recursive: true });
  for (let n = 2, dir = base; ; n += 1) {
    try {
      fs.mkdirSync(dir);
      return dir;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      dir = [base, n].join('-');
    }
  }
}

export const runDirPath = (root, slug, runStamp = stamp()) => {
  // `2026-08-13_235525_2026-08-13_plan4-6g-ceiling-scope` duplicated the order date. Only the
  // directory copy is stripped: the slug stored in status.json stays verbatim, because a run
  // with neither order_id nor task_hash is found by its stored slug alone (meta/chain.mjs).
  const stripped = String(slug).replace(/^\d{4}-\d{2}-\d{2}[_-]/, '');
  // An order id that is nothing but a date would otherwise name a folder ending in `_`.
  const directorySlug = stripped || String(slug);
  return path.join(root, `${runStamp}_${directorySlug}`);
};
