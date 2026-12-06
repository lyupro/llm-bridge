/** Leaves a committed row in WAL for the Plan_84 D9 advisor's first pre-mortem. */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(path.join(process.argv[2], 'opencode.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA wal_autocheckpoint = 0;
  CREATE TABLE witness (id INTEGER PRIMARY KEY, label TEXT);
  INSERT INTO witness VALUES (1, 'seed one'), (2, 'seed two');
  PRAGMA wal_checkpoint(TRUNCATE);
  INSERT INTO witness VALUES (3, 'committed in WAL');
`);
// A clean close would checkpoint the last row, defeating the control.
process.exit(0);
