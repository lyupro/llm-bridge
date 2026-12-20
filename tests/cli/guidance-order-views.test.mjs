/** Exercises the installed compact guidance and evaluates its task forms without registering runs. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { guidance } from '../../cli/guidance.mjs';
import { makeHomeImage } from '../home-image.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const load = (home, module) => import(pathToFileURL(path.join(home, 'lib', module)).href);

async function installedTopic(home, topic) {
  const { output, exitCode } = await guidance([topic], { env: { LLM_BRIDGE_HOME: home } });
  assert.equal(exitCode, 0, output);
  return output;
}

function bodyForms(text, agents) {
  const sections = text.split(/^## (codex-[a-z-]+)[ \t]*\r?\n/m);
  const forms = new Map();
  for (let index = 1; index < sections.length; index += 2) {
    const agent = sections[index];
    const example = /^\x60{3}markdown\r?\n([\s\S]+?)\r?\n\x60{3}$/m.exec(sections[index + 1]);
    assert.ok(example, `missing body form for ${agent}`);
    assert.ok(!forms.has(agent), `duplicate body form for ${agent}`);
    forms.set(agent, example[1].replace(/\r\n/g, '\n'));
  }
  for (const agent of Object.keys(agents)) assert.ok(forms.has(agent), `missing body form for ${agent}`);
  assert.deepEqual([...forms.keys()].sort(), Object.keys(agents).sort());
  return forms;
}

test('installed order views fit their UTF-8 limits with the real shell sequence list', async (t) => {
  const home = await makeHomeImage(t);
  const start = await installedTopic(home, 'order-start');
  const next = await installedTopic(home, 'order-next');
  for (const [topic, text, limit] of [['order-start', start, 9000], ['order-next', next, 5000]]) {
    assert.match(text, new RegExp(`^# ${topic}\\r?\\n`));
    assert.doesNotMatch(text, /\{\{/);
    const bytes = Buffer.byteLength(text, 'utf8');
    assert.ok(bytes <= limit, `${topic}: ${bytes} exceeds ${limit} bytes`);
  }
  const { SHELL_UNSAFE_SEQUENCES } = await load(home, 'shell-unsafe.mjs');
  const shellList = /Forbidden shell sequences are (.*?)\./.exec(start)?.[1];
  assert.deepEqual(shellList?.split(', ').map((entry) => entry === '`` ` ``' ? '`' : entry.slice(1, -1)),
    SHELL_UNSAFE_SEQUENCES);
});

test('the installed first-order topic supplies a form for every agent and rejects an uncovered agent', async (t) => {
  const home = await makeHomeImage(t);
  const { AGENTS } = await load(home, 'agents.mjs');
  const start = await installedTopic(home, 'order-start');
  assert.equal(bodyForms(start, AGENTS).size, Object.keys(AGENTS).length);
  const fixture = { ...AGENTS, 'codex-fixture': { role: 'fixture' } };
  assert.throws(() => bodyForms(start, fixture), /missing body form for codex-fixture/);
});

test('orders composed from installed guidance pass dispatcher and launch evaluation for every role', async (t) => {
  const home = await makeHomeImage(t);
  const { AGENTS } = await load(home, 'agents.mjs');
  const { parseDispatcherCall } = await load(home, 'dispatcher-call.mjs');
  const { evaluateOrder } = await load(home, 'order-evaluation.mjs');
  const { prepareLaunch } = await load(home, 'runner/prepare-launch.mjs');
  const { resolveProjectRunsDir } = await load(home, 'runner/project-dir.mjs');
  const start = await installedTopic(home, 'order-start');
  const forms = bodyForms(start, AGENTS);
  const callFormat = /`(task file: <absolute path>)`/.exec(start)?.[1];
  assert.ok(callFormat);

  const temp = makeTempTree('order-view-evaluation-');
  t.after(() => removeTempTree(temp));
  const repo = path.join(temp, 'project');
  const runsRoot = path.join(temp, 'records');
  const resolution = { root: runsRoot, retired: [], staleOverride: null };
  const budgets = Object.fromEntries(Object.values(AGENTS).map(({ role, budget }) =>
    [role, typeof budget === 'number' ? { default: budget } : budget]));

  for (const file of ['src/component.mjs', 'src/consumer.mjs', 'docs/decisions.md']) {
    await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await fs.writeFile(path.join(repo, file), 'Fixture for order evaluation.\n', 'utf8');
  }

  async function check(agent, orderText) {
    // The sample's files live in a directory outside Git, so the documented repository label applies.
    const taskFilePath = path.join(repo, 'order.md').split(path.sep).join('/');
    await fs.writeFile(taskFilePath, `repository: ${path.posix.dirname(taskFilePath)}\n${orderText}\n`, 'utf8');
    const call = parseDispatcherCall(agent, callFormat.replace('<absolute path>', taskFilePath));
    assert.deepEqual(call.problems, []);
    assert.equal(call.inputs.get('task file'), taskFilePath);
    const document = evaluateOrder({ agent, taskFilePath });
    assert.equal(document.ok, true, document.text);
    assert.ifError(document.taskDocumentError);
    const outcome = await prepareLaunch({
      opts: { agent, 'task-file': taskFilePath }, document, cwd: repo,
      runEnv: { budgets, models: {} }, resolution, isolationFlags: [],
      now: new Date(2026, 11, 19, 12), platform: process.platform, recoveryBrake: { value: 'off' },
      attachAt: () => null,
    });
    assert.equal(outcome.refusal, undefined, outcome.refusal?.text);
    await assert.rejects(fs.stat(outcome.runDir), { code: 'ENOENT' });
    return { document, outcome };
  }

  const advisorScope = forms.get('codex-advisor');
  const advisorBody = advisorScope.slice(advisorScope.indexOf('\n\n') + 2);
  assert.match(advisorBody, /^## Question\n/);
  const arbitration = `order id: arbitrate-validator\n\n${advisorBody}\n\n${forms.get('codex-arbiter')}`;

  for (const [agent, form] of forms) {
    await t.test(agent, async () => {
      await check(agent, agent === 'codex-arbiter' ? arbitration : form);
    });
  }
  await assert.rejects(fs.stat(runsRoot), { code: 'ENOENT' });

  const scopeRun = '2026-12-19_110000_choose-validator';
  const scopeDir = path.join(resolveProjectRunsDir(runsRoot, repo, { create: false }).dir, scopeRun);
  const scopeMeta = { agent: 'codex-advisor', phase: 'scope', status: 'OK' };
  await fs.mkdir(scopeDir, { recursive: true });
  const writeScope = (file, value) => fs.writeFile(path.join(scopeDir, file), JSON.stringify(value), 'utf8');
  await writeScope('meta.json', scopeMeta);
  const orderId = /^order id: (.+)$/m.exec(advisorScope)[1];
  await writeScope('status.json', { ...scopeMeta, order_id: orderId, slug: orderId, repo, state: 'finished' });
  const advise = advisorScope.replace('phase: scope',
    `phase: advise\ncontinue: ${scopeRun} — Settle the validation boundary`);
  for (const missingPaths of [[], ['src/consumer.mjs']]) {
    await t.test(`advisor advise after ${missingPaths.length ? 'insufficient' : 'sufficient'} scope`, async () => {
      await writeScope('result.json', { missing_paths: missingPaths, predicted_risks: [] });
      const { document, outcome } = await check('codex-advisor', advise);
      assert.equal(document.order.get('order id'), orderId);
      assert.equal(outcome.continuationGrant.run, scopeRun);
      assert.equal(outcome.advisorTask.decisions, document.order.get('decisions'));
      assert.deepEqual(outcome.advisorTask.scope.missing_paths, missingPaths);
    });
  }
});
