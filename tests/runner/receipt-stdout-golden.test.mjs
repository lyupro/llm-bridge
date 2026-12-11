/** Freezes the runner's complete receipt and notice stdout before print sites move, as required by OW-098 D6. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { exitCodeFor } from '../../src/home/lib/write-meta.mjs';
import { attaching, fixture, order, run, running } from './attach-fixtures.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { baseArgs, mockedLauncher } from './pre-start-fixtures.mjs';
import { runContractFixture } from './run-contract-fixtures.mjs';

function loggedStdout(lines) {
  return lines.map((line) => `${line}\n`).join('');
}

function registeredRunId(runDir) {
  return JSON.parse(fs.readFileSync(path.join(runDir, 'run-id.json'), 'utf8')).runId;
}

test('launch prints the run receipt and repeat hint while the worker is held', (t) => {
  const contract = runContractFixture(t);
  const { code, stdout, stderr } = contract.invoke();
  assert.equal(code, EXIT.OK, stderr || stdout);
  const [runDir] = contract.workerStarts();
  assert.ok(runDir, 'the worker was started');
  assert.equal(fs.existsSync(path.join(runDir, 'meta.json')), false);
  const { orderId, agent, slug, workerPid } = contract.receiptValues(runDir);

  assert.equal(stdout, `RUN=${runDir} order-id=${orderId} run-id=${registeredRunId(runDir)}
STARTED agent=${agent} slug=${slug} order-id=${orderId} worker-pid=${workerPid}
To get the verdict, repeat the identical command with the same \`order id:\`; it will attach to this run and will not start a second run.
`);
});

test('a worker spawn error keeps the first run receipt and prints no STARTED line', (t) => {
  const root = fixture(t);
  const repo = path.join(root, 'repo');
  const runsRoot = path.join(root, 'runs');
  fs.mkdirSync(repo);
  const orderId = 'spawn-order';
  const source = `
${launcherProcessMocks({ worker: 'error', probe: 'marker' })}
process.exit = (code = 0) => { process.exitCode = code; };
`;
  const output = mockedLauncher(source, baseArgs('codex-review', repo, orderId, 'worker refusal'), {
    LLM_BRIDGE_RUNS_ROOT: runsRoot,
  }, repo);

  assert.equal(output.status, 1, output.stderr);
  const statuses = fs.readdirSync(runsRoot, { recursive: true })
    .filter((file) => path.basename(file) === 'status.json');
  assert.equal(statuses.length, 1, 'one run was registered');
  const runDir = path.dirname(path.join(runsRoot, statuses[0]));
  const lines = output.stdout.split(/\r?\n/);
  assert.equal(lines[0], `RUN=${runDir} order-id=${orderId} run-id=${registeredRunId(runDir)}`);
  assert.ok(lines.every((line) => !line.startsWith('STARTED')), output.stdout);
});

test('a repeat prints the saved failure and its provenance', (t) => {
  const contract = runContractFixture(t);
  const first = contract.invoke();
  assert.equal(first.code, EXIT.OK, first.stderr || first.stdout);
  const [runDir] = contract.workerStarts();
  assert.ok(runDir, 'the worker was started');
  const { orderId, started } = contract.receiptValues(runDir);
  const runName = path.basename(runDir);
  contract.releaseFailure();

  const { code, stdout, stderr } = contract.invoke();
  assert.equal(code, exitCodeFor('FAIL'), stderr || stdout);
  assert.equal(stdout, `ATTACH=${runDir} order-id=${orderId} started=${started} run-id=${registeredRunId(runDir)}
This is the answer of the previous run started at ${started}; no new work was started.
FAIL — fixture worker completed
Ready grant line: continue: ${runName} — reason not recorded. Ready retry line: retry: ${runName} — reason not recorded (repeats that pass under order ${orderId}).
`);
});

test('a live repeat prints the waiting notice followed by the eventual reply', async (t) => {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const status = running(repo);
  const dir = run(runsRoot, '2026-08-04_090000_async-start', status);
  const answering = setTimeout(() => {
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ status: 'OK' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'reply.txt'), 'OK — arrived later\n', 'utf8');
  }, 50);
  t.after(() => clearTimeout(answering));

  const { code, lines } = await attaching(order(runsRoot, repo));
  assert.equal(code, EXIT.OK);
  const { order_id: orderId, started_at: startedAt } = status;
  assert.equal(loggedStdout(lines), `ATTACH=${dir} order-id=${orderId} started=${startedAt}
Attached to the run already in progress since ${startedAt}; no new work was started, and this invocation is waiting for its verdict.
OK — arrived later
`);
});

test('--no-wait prints the live run receipt, elapsed time and Action row', async (t) => {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const now = Date.now();
  const startedAt = new Date(now - 65_000).toISOString();
  const status = running(repo, { started_at: startedAt });
  const dir = run(runsRoot, '2026-08-04_090000_async-start', status, { heartbeat: `${now}\n` });
  const clock = t.mock.method(Date, 'now', () => now);

  const { code, lines } = await attaching(order(runsRoot, repo, { noWait: true }))
    .finally(() => clock.mock.restore());
  assert.equal(code, EXIT.PENDING);
  assert.equal(loggedStdout(lines), `ATTACH=${dir} order-id=${status.order_id} started=${startedAt}
Run is still in progress; elapsed 1m 5s.
Action: the run is still working and nothing new was started; repeat the same call without --no-wait to wait for its verdict; never start the order again under another id
`);
});

test('--no-wait prints the missing run notice and Action row', async (t) => {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const args = order(runsRoot, repo, { noWait: true });

  const { code, lines } = await attaching(args);
  assert.equal(code, EXIT.PENDING);
  assert.equal(loggedStdout(lines), `No run exists for order id "${args.orderId}"; --no-wait never starts a new run.
Action: no run exists for this order and --no-wait never starts one; call again without --no-wait to start it
`);
});

test('--no-wait prints a marked run ID only when it can be read', async (t) => {
  const runId = '12345678-0000-4000-8000-000000000003';
  const recordedIdFile = JSON.stringify({ version: 1, runId });
  for (const [label, idFile, suffix] of [
    ['recorded', recordedIdFile, ` run-id=${runId}`],
    ['missing', null, ''],
    ['invalid', '{}', ''],
    ['thrown', recordedIdFile, ''],
  ]) {
    await t.test(label, async (t) => {
      const runsRoot = fixture(t);
      const repo = path.join(runsRoot, 'repo');
      const status = running(repo);
      const files = idFile === null ? {} : { 'run-id.json': idFile };
      const dir = run(runsRoot, '2026-08-04_090000.rid1_async-start', status, files);
      if (label === 'thrown') {
        // D36 keeps the receipt when the reader throws even with a valid ID on disk.
        const statSync = fs.statSync;
        t.mock.method(fs, 'statSync', (file, ...args) => {
          if (file === dir) throw new Error('cannot stat the run folder');
          return statSync(file, ...args);
        });
      }

      const { code, lines } = await attaching(order(runsRoot, repo, { noWait: true }));
      assert.equal(code, EXIT.PENDING);
      assert.equal(lines[0], `ATTACH=${dir} order-id=${status.order_id} started=${status.started_at}${suffix}`);
    });
  }
});

const PARENT = '2026-10-03_180000_advise';
const CHILD = '2026-10-03_180200_automatic';
const PARENT_REPLY = 'FAIL — parent stalled';

function continuationParent(t, { parent = PARENT, child = CHILD, runIdFiles = {} } = {}) {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const identity = { agent: 'codex-advisor', phase: 'advise', continued_from: 'scope-run' };
  const parentStatus = running(repo, {
    ...identity,
    state: 'finished',
    started_at: '2026-10-03T18:00:00.000Z',
    recovery: { automatic: true, child },
  });
  const parentDir = run(runsRoot, parent, parentStatus, {
    'meta.json': JSON.stringify({ status: 'FAIL' }),
    'reply.txt': `${PARENT_REPLY}\n`,
    ...runIdFiles,
  });
  const childStatus = running(repo, {
    ...identity,
    started_at: '2026-10-03T18:02:00.000Z',
    resumed_from: parent,
    recovery: { automatic: true, attempt: 2, parent },
  });
  return { runsRoot, repo, parentDir, parentStatus, childStatus };
}

test('a repeat prints the cached parent failure and successful automatic continuation', async (t) => {
  const { runsRoot, repo, parentDir, parentStatus, childStatus } = continuationParent(t);
  const childReply = 'OK — child completed';
  const childDir = run(runsRoot, CHILD, { ...childStatus, state: 'finished' }, {
    'meta.json': JSON.stringify({ status: 'OK' }),
    'reply.txt': `${childReply}\n`,
  });

  const { code, lines } = await attaching(order(runsRoot, repo));
  assert.equal(code, EXIT.OK);
  assert.equal(loggedStdout(lines), `ATTACH=${parentDir} order-id=${parentStatus.order_id} started=${parentStatus.started_at}
This is the answer of the previous run started at ${parentStatus.started_at}; no new work was started.
${PARENT_REPLY}
CONTINUED=${childDir} from=${PARENT}
The run above stopped and was continued automatically in the same Codex thread; the verdict below is the continuation's.
ATTACH=${childDir} order-id=${childStatus.order_id} started=${childStatus.started_at}
This is the answer of the previous run started at ${childStatus.started_at}; no new work was started.
${childReply}
`);
});

test('a repeat prints the recorded ID of each automatic continuation folder', async (t) => {
  const parent = '2026-10-03_180000.rid1_advise';
  const child = '2026-10-03_180200.rid1_automatic';
  const parentId = '12345678-0000-4000-8000-000000000001';
  const childId = '12345678-0000-4000-8000-000000000002';
  const { runsRoot, repo, parentDir, parentStatus, childStatus } = continuationParent(t, {
    parent, child, runIdFiles: { 'run-id.json': JSON.stringify({ version: 1, runId: parentId }) },
  });
  const childDir = run(runsRoot, child, { ...childStatus, state: 'finished' }, {
    'meta.json': JSON.stringify({ status: 'OK' }),
    'reply.txt': 'OK — child completed\n',
    'run-id.json': JSON.stringify({ version: 1, runId: childId }),
  });

  const { code, lines } = await attaching(order(runsRoot, repo));
  assert.equal(code, EXIT.OK);
  assert.deepEqual(lines.filter((line) => line.startsWith('ATTACH=')), [
    `ATTACH=${parentDir} order-id=${parentStatus.order_id} started=${parentStatus.started_at} run-id=${parentId}`,
    `ATTACH=${childDir} order-id=${childStatus.order_id} started=${childStatus.started_at} run-id=${childId}`,
  ]);
});

test('a repeat prints the automatic continuation failure and its repair grants', async (t) => {
  const { runsRoot, repo, parentDir, parentStatus, childStatus } = continuationParent(t);
  const childReply = 'FAIL — child stalled';
  const childDir = run(runsRoot, CHILD, { ...childStatus, state: 'finished' }, {
    'meta.json': JSON.stringify({ status: 'FAIL' }),
    'reply.txt': `${childReply}\n`,
  });

  const { code, lines } = await attaching(order(runsRoot, repo));
  assert.equal(code, EXIT.FAIL);
  assert.equal(loggedStdout(lines), `ATTACH=${parentDir} order-id=${parentStatus.order_id} started=${parentStatus.started_at}
This is the answer of the previous run started at ${parentStatus.started_at}; no new work was started.
${PARENT_REPLY}
CONTINUED=${childDir} from=${PARENT}
The run above stopped and was continued automatically in the same Codex thread; the verdict below is the continuation's.
ATTACH=${childDir} order-id=${childStatus.order_id} started=${childStatus.started_at}
This is the answer of the previous run started at ${childStatus.started_at}; no new work was started.
${childReply}
Ready grant line: continue: ${CHILD} — reason not recorded. Ready retry line: retry: ${CHILD} — reason not recorded (repeats that pass under order ${childStatus.order_id}).
`);
});

test('a repeat prints the parent verdict when the automatic continuation never started Codex', async (t) => {
  const { runsRoot, repo, parentDir, parentStatus, childStatus } = continuationParent(t);
  const childDir = run(runsRoot, CHILD, { ...childStatus, state: 'aborted_pre_start' });

  const { code, lines } = await attaching(order(runsRoot, repo));
  assert.equal(code, EXIT.FAIL);
  assert.equal(loggedStdout(lines), `ATTACH=${parentDir} order-id=${parentStatus.order_id} started=${parentStatus.started_at}
This is the answer of the previous run started at ${parentStatus.started_at}; no new work was started.
${PARENT_REPLY}
Automatic continuation ${childDir} never started Codex; the verdict above is final.
Ready grant line: continue: ${PARENT} — reason not recorded. Ready retry line: retry: ${PARENT} — reason not recorded (repeats that pass under order ${parentStatus.order_id}).
`);
});

test('a repeat prints the parent verdict when the automatic continuation record is unusable', async (t) => {
  const { runsRoot, repo, parentDir, parentStatus } = continuationParent(t);

  const { code, lines } = await attaching(order(runsRoot, repo));
  assert.equal(code, EXIT.FAIL);
  assert.equal(loggedStdout(lines), `ATTACH=${parentDir} order-id=${parentStatus.order_id} started=${parentStatus.started_at}
This is the answer of the previous run started at ${parentStatus.started_at}; no new work was started.
${PARENT_REPLY}
Automatic continuation record of ${parentDir} is unusable (child-missing); the verdict above is final.
Ready grant line: continue: ${PARENT} — reason not recorded. Ready retry line: retry: ${PARENT} — reason not recorded (repeats that pass under order ${parentStatus.order_id}).
`);
});
