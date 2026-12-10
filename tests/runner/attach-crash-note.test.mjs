/** Guards OW-098 D21 crash diagnostics alongside live and saved replies. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runnerCrashNoteBytes } from '../../src/home/lib/meta/runner-crash-note.mjs';
import { readyGrantLines } from '../../src/home/lib/runner/continuation.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { attaching, fixture, order, run, running } from './attach-fixtures.mjs';

const RUN = '2026-08-04_090000_async-start';
const STARTED = '2026-08-04T09:00:00.000Z';
const CRASH = 'Échec after verdict';
const REPLY = 'LIMIT — the worker answered';
const SAVED_FILES = { 'meta.json': '{"status":"LIMIT"}', 'reply.txt': `${REPLY}\n` };

function saveNote(dir, phase) {
  fs.writeFileSync(path.join(dir, 'runner-crash.json'), runnerCrashNoteBytes({
    version: 1, phase, error: CRASH, log: 'stderr.log',
  }));
}

const finishedCases = [
  ['an after_reply note', (dir) => saveNote(dir, 'after_reply'), (dir) => [
    `Runner crashed after answering: ${CRASH} · stack in ${path.join(dir, 'stderr.log')}`,
  ]],
  ['a before_reply note', (dir) => saveNote(dir, 'before_reply'), (dir) => [
    'Runner crashed before publishing its reply; the reply is the recorded close text: '
      + `${CRASH} · stack in ${path.join(dir, 'stderr.log')}`,
  ]],
  ['a reply_not_published note', (dir) => saveNote(dir, 'reply_not_published'), (dir) => [
    `Runner crashed and could not publish its reply: ${CRASH} · stack in ${path.join(dir, 'stderr.log')}`,
  ]],
  ['an invalid note', (dir) => fs.writeFileSync(path.join(dir, 'runner-crash.json'), '{', 'utf8'), (dir) => [
    `Runner crash note is invalid: ${path.join(dir, 'runner-crash.json')}`,
  ]],
  ['an unreadable note', (dir) => fs.mkdirSync(path.join(dir, 'runner-crash.json')), (dir) => [
    `Runner crash note is unreadable: ${path.join(dir, 'runner-crash.json')}`,
  ]],
  ['no note', () => {}, () => []],
];

for (const [label, prepareNote, expectedLines] of finishedCases) {
  test(`repeat attach preserves the saved reply and verdict with ${label}`, async (t) => {
    const runsRoot = fixture(t);
    const repo = path.join(runsRoot, 'repo');
    const dir = run(runsRoot, RUN, running(repo, { state: 'finished' }), SAVED_FILES);
    prepareNote(dir);

    const request = order(runsRoot, repo);
    assert.deepEqual(await attaching(request), {
      code: EXIT.LIMIT,
      lines: [
        `ATTACH=${dir} order-id=order-1 started=${STARTED}`,
        `This is the answer of the previous run started at ${STARTED}; no new work was started.`,
        REPLY,
        ...expectedLines(dir),
        readyGrantLines(runsRoot, [RUN], request.agent),
      ],
    });
    assert.equal(fs.readFileSync(path.join(dir, 'reply.txt'), 'utf8'), SAVED_FILES['reply.txt']);
    assert.equal(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'), SAVED_FILES['meta.json']);
  });
}

test('attach prints the crash note before following an automatic continuation', async (t) => {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const child = '2026-08-04_090200_automatic';
  const dir = run(runsRoot, RUN, running(repo, {
    state: 'finished', recovery: { automatic: true, child },
  }), SAVED_FILES);
  const childDir = run(runsRoot, child, running(repo, {
    state: 'finished', started_at: '2026-08-04T09:02:00.000Z', resumed_from: RUN,
    recovery: { automatic: true, attempt: 2, parent: RUN },
  }), { 'meta.json': '{"status":"OK"}', 'reply.txt': 'OK — continuation answered\n' });
  saveNote(dir, 'after_reply');

  const { code, lines } = await attaching(order(runsRoot, repo));

  assert.equal(code, EXIT.OK);
  assert.deepEqual(lines.slice(2, 5), [
    REPLY,
    `Runner crashed after answering: ${CRASH} · stack in ${path.join(dir, 'stderr.log')}`,
    `CONTINUED=${childDir} from=${RUN}`,
  ]);
  assert.equal(lines.at(-1), 'OK — continuation answered');
});

test('a live attach shows a note already available at the first reply print', async (t) => {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const dir = run(runsRoot, RUN, running(repo));

  const result = await attaching(order(runsRoot, repo, { beforeWait: () => {
    for (const [file, contents] of Object.entries(SAVED_FILES)) {
      fs.writeFileSync(path.join(dir, file), contents, 'utf8');
    }
    saveNote(dir, 'after_reply');
  } }));

  assert.deepEqual(result, {
    code: EXIT.LIMIT,
    lines: [
      `ATTACH=${dir} order-id=order-1 started=${STARTED}`,
      `Attached to the run already in progress since ${STARTED}; no new work was started, and this invocation is waiting for its verdict.`,
      REPLY,
      `Runner crashed after answering: ${CRASH} · stack in ${path.join(dir, 'stderr.log')}`,
    ],
  });
});
