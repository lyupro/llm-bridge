/** Guards Plan_85 D41 witness creation, live review capture, and metadata publication. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { BRAND_HOME } from '../../src/home/lib/brand-home.mjs';
import { CLI_NAMES } from '../../src/home/lib/cli-names.mjs';
import { agentRole } from '../../src/home/lib/agents.mjs';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { directoryDigest } from '../../src/home/lib/kernel-lock.mjs';
import { runCodex } from '../../src/home/lib/runner/codex-cmd.mjs';
import { gitReadAttemptNotice } from '../../src/home/lib/runner/git-read-prompt.mjs';
import { publishGitReadBinding } from '../../src/home/lib/runner/git-read-publish.mjs';
import { setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { startGitRead } from '../../src/home/lib/runner/worker-git-read.mjs';
import { worker } from '../../src/home/lib/runner/worker.mjs';
import { collect, exitCodeFor } from '../../src/home/lib/write-meta.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const task = 'Frozen task\n';
const required = ['status', 'diff-head'];

function fixture(t, agent, deliver = false) {
  const root = makeTempTree('git-read-witness-wiring-');
  t.after(() => removeTempTree(root));
  const runDir = path.join(root, 'run');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(runDir);
  const { recordFile, digest, launchId, expiresAt } = publishGitReadBinding({
    runDir, homeRoot: root, agent, phase: null, repoRoot: root, budgetMinutes: 5, now: new Date(),
    grant: { paths: { kind: 'whole' }, operations: required, target: { kind: 'uncommitted' }, history: null },
  });
  const order = { agent, repo: root, args: ['exec'], budget_minutes: 5, git_read: {
    record_file: recordFile, digest, launch_id: launchId, expires_at: expiresAt,
    ...(deliver ? { delivery: { enabled: true, preflight_outcome: 'ok', preflight_home_id: directoryDigest(root) } } : {}),
  } };
  fs.writeFileSync(path.join(runDir, 'worker.json'), JSON.stringify(order), 'utf8');
  fs.writeFileSync(path.join(runDir, 'task.md'), task, 'utf8');
  return { root, runDir, stateDir, order, digest, launchId, now: () => new Date() };
}

test('only a bound review starts a witness, even if delivery is disabled', async (t) => {
  const review = fixture(t, 'codex-review');
  const started = await startGitRead(review);
  try {
    assert.equal(started.deliver, false);
    assert.deepEqual(started.witness.summary(), {
      version: 1, launch_id: review.launchId, digest: review.digest, required,
      credited: [], uncredited: [], missing: required, capture_lost: null, delivery: 'unverified',
    });
  } finally {
    await started.finish();
  }

  const unbound = await startGitRead({ order: { agent: 'codex-review' } });
  assert.equal(unbound.witness, null);
  const scout = await startGitRead(fixture(t, 'codex-scout'));
  try {
    assert.equal(scout.witness, null);
  } finally {
    await scout.finish();
  }
});

async function runPass(t, f, { deliver = false, drained = true } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  const previousStateDir = BRAND_HOME.stateDir;
  BRAND_HOME.stateDir = f.stateDir;
  t.after(() => { BRAND_HOME.stateDir = previousStateDir; });
  setWorkerDir(f.runDir);

  const { agent, git_read: binding } = f.order;
  const hasWitness = agent === 'codex-review';
  const { protocolVersion } = readJsonFileSync(binding.record_file);
  const eventOutput = `${JSON.stringify({ ok: true, operation: 'status', output: '', receipt: {
    launchId: f.launchId, digest: f.digest, protocolVersion,
  } })}\n`;
  let token;
  let published;
  await worker(f.runDir, {
    admitWorker: async () => ({ admitted: true }),
    runCodex(args, prompt, eventsPath, budget, options) {
      [token] = options.secrets;
      assert.ok(token);
      assert.equal(prompt, task + gitReadAttemptNotice(agentRole(agent), deliver ? token : null));
      assert.equal(Object.hasOwn(options, 'lineObserver'), hasWitness);
      const run = runCodex(args, prompt, eventsPath, budget, { ...options, graceMs: 5 });
      if (hasWitness) {
        fs.writeFileSync(path.join(f.runDir, 'review.json'),
          JSON.stringify({ verdict: 'approve', findings: [] }), 'utf8');
      }
      if (deliver) {
        child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: {
          type: 'command_execution', id: 'item_1', command: `${CLI_NAMES[0]} git-read status --binding ${token}`,
          status: 'completed', exit_code: 0, aggregated_output: eventOutput,
        } })}\n`);
      }
      child.stdout.end();
      child.stderr.write(deliver ? `stderr ${token}` : 'fixture stderr');
      if (drained) child.stderr.end();
      child.emit('exit', 0);
      if (drained) child.emit('close', 0);
      return run;
    },
    async collect(...args) {
      assert.equal(args.length, hasWitness ? 4 : 3);
      assert.deepEqual(args.slice(0, 3), [f.runDir, agent, 0]);
      const metaPath = path.join(f.runDir, 'meta.json');
      assert.equal(fs.existsSync(metaPath), false);
      const result = await collect(...args);
      published = readJsonFileSync(metaPath);
      assert.deepEqual(published.git_read_evidence, args[3]?.gitReadEvidence);
      assert.equal(Object.hasOwn(published, 'git_read_evidence'), hasWitness);
      return result;
    },
    commitRunRecord() {},
    exit(code) { assert.equal(code, exitCodeFor(published.status)); },
  });

  const status = readJsonFileSync(path.join(f.runDir, 'status.json'));
  assert.equal(status.state, 'finished');
  assert.equal(status.status, published.status);
  assert.equal(status.stdio_drained, drained);
  assert.equal(Object.hasOwn(status, 'git_read_evidence'), false);
  for (const entry of fs.readdirSync(f.root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const contents = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8');
      assert.ok(!contents.includes(token), `Binding key leaked to ${entry.name}`);
    }
  }
  return { published, eventOutput };
}

test('a live review credits a receipt before scrubbing and publishes the summary in meta.json', async (t) => {
  const f = fixture(t, 'codex-review', true);
  const { published, eventOutput } = await runPass(t, f, { deliver: true });
  assert.deepEqual(published.git_read_evidence, {
    version: 1, launch_id: f.launchId, digest: f.digest, required,
    credited: [{ operation: 'status', item_id: 'item_1', output_bytes: Buffer.byteLength(eventOutput, 'utf8'),
      output_sha256: createHash('sha256').update(eventOutput, 'utf8').digest('hex') }],
    uncredited: [], missing: ['diff-head'], capture_lost: null, delivery: 'unverified',
  });
  assert.equal(published.status, 'FAIL');
  assert.equal(published.result_ok, true);
  assert.equal(published.reason_rule, 'git-evidence-unavailable');
  assert.equal(published.reason, 'git-evidence-unavailable: unproven diff-head');
});

test('a review with a withheld key records undrained stdio and no credited calls', async (t) => {
  const f = fixture(t, 'codex-review');
  const { published } = await runPass(t, f, { drained: false });
  assert.equal(published.git_read_evidence.capture_lost, 'stdio-not-drained');
  assert.deepEqual(published.git_read_evidence.credited, []);
  assert.deepEqual(published.git_read_evidence.missing, required);
  assert.equal(published.result_ok, true);
  assert.equal(published.reason_rule, 'git-evidence-unavailable');
  assert.match(published.reason, /^git-evidence-unavailable: capture lost \(stdio-not-drained\)/);
});

test('a bound scout uses the existing collect signature and publishes no summary', async (t) => {
  await runPass(t, fixture(t, 'codex-scout'));
});

test('collect publishes only plain evidence objects', async (t) => {
  const { runDir } = fixture(t, 'codex-review');
  for (const gitReadEvidence of [undefined, null, [], 'invalid', new Date(0)]) {
    const { meta } = await collect(runDir, 'codex-review', 0, { gitReadEvidence });
    assert.equal(Object.hasOwn(meta, 'git_read_evidence'), false);
    assert.equal(Object.hasOwn(readJsonFileSync(path.join(runDir, 'meta.json')), 'git_read_evidence'), false);
  }
  const gitReadEvidence = Object.assign(Object.create(null), { version: 1 });
  await collect(runDir, 'codex-review', 0, { gitReadEvidence });
  assert.deepEqual(readJsonFileSync(path.join(runDir, 'meta.json')).git_read_evidence, { version: 1 });
});
