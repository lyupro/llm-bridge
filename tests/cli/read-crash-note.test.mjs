/** Guards OW-098 D21 diagnostics for every resolved run read outcome. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { read } from '../../cli/read.mjs';
import { runnerCrashNoteBytes } from '../../src/home/lib/meta/runner-crash-note.mjs';
import { withTempTree } from '../temp-tree.mjs';

const cases = [
  {
    label: 'rendered events',
    events: '{"type":"turn.started"}\n{"type":"item.completed","item":{"type":"agent_message","text":"Worker answer"}}\n',
    exitCode: 0,
    output: () => 'turn.started\n\nagent_message\nWorker answer',
  },
  {
    label: 'an empty stream', events: '', exitCode: 1,
    output: (dir) => `Run ${dir} has an empty events.jsonl: Codex wrote no event before the run ended.`,
  },
  {
    label: 'a missing stream', exitCode: 1,
    output: (dir) => `Run ${dir} has no events.jsonl; it predates the event stream.`,
  },
  {
    label: 'a refusal before start', state: 'aborted_pre_start', exitCode: 1,
    output: (dir) => `Run ${dir} was refused before Codex started (state aborted_pre_start), so it has no events.jsonl.`,
  },
  {
    label: 'a missing stream while running', state: 'running', exitCode: 1,
    output: (dir) => `Run ${dir} has no events.jsonl yet: Codex has not started; repeat the command shortly.`,
  },
];

const crashPhases = [
  ['after_reply', 'Runner crashed after answering'],
  ['before_reply', 'Runner crashed before publishing its reply; the reply is the recorded close text'],
  ['reply_not_published', 'Runner crashed and could not publish its reply'],
];

for (const { label, events, state, exitCode, output } of cases) {
  test(`read preserves the output and exit code for ${label} and appends any later note`, () => (
    withTempTree('read-crash-note-', (dir) => {
      if (events !== undefined) fs.writeFileSync(path.join(dir, 'events.jsonl'), events, 'utf8');
      if (state !== undefined) fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ state }), 'utf8');

      const request = { run: dir, runsRootPath: dir };
      const message = output(dir);
      assert.deepEqual(read(request), { exitCode, output: message });

      for (const [phase, sentence] of crashPhases) {
        fs.writeFileSync(path.join(dir, 'runner-crash.json'), runnerCrashNoteBytes({
          version: 1, phase, error: 'Échec', log: 'stderr.log',
        }));
        const diagnostic = `${sentence}: Échec · stack in ${path.join(dir, 'stderr.log')}`;
        assert.deepEqual(read(request), { exitCode, output: `${message}\n\n${diagnostic}` });
      }
    })
  ));
}
