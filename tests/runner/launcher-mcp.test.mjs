/** Guards OW-140 D1 from order admission through the worker's real argument transport and reply. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { firstStdoutReceiptDir } from '../../src/home/lib/run-receipts.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { installFakeCodex } from './fake-codex.mjs';
import { launcherProcessMocks } from './launcher-mocks.mjs';
import { orderInvocation } from './order-invocation.mjs';
import { mockedLauncher } from './pre-start-fixtures.mjs';
import { failedThread } from './resume-launch-run.test.mjs';

const LAUNCHER = new URL('../../src/home/lib/runner/launcher.mjs', import.meta.url).href;
const SNAPSHOT = new URL('../../src/home/lib/runner/launch-snapshot.mjs', import.meta.url).href;
const SERVERS = `[mcp_servers.browser]
command = 'personal-command'
[mcp_servers.'ui.tools']
command = 'personal-command'
[mcp_servers.'with space']
url = 'https://private.example.test/mcp'
`;
const CHANGED = "[mcp_servers.changed]\ncommand = 'personal-command'\n";
const OVERRIDE = "mcp_servers={'ui.tools'={enabled=false},'with space'={enabled=false}}";
const OPTIONS = '## Options\n- keep: Keep the boundary.\n- split: Split the boundary.\n\n';
const PATHS = '## Paths\n- source.mjs\n';
const TASKS = {
  'codex-advisor': OPTIONS + PATHS,
  'codex-arbiter': '## Question\nWhich boundary should own the decision?\n\n' + OPTIONS
    + '## Trigger\nirreversible\n\n## Position\nkeep: Preserve the entry point.\n\n' + PATHS,
};

function fixture(config = SERVERS) {
  const root = makeTempTree('launcher-mcp-');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codex-home');
  const runs = path.join(root, 'runs');
  for (const dir of [repo, home, codexHome]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(repo, 'source.mjs'), 'export default 1;\n', 'utf8');
  const configPath = path.join(codexHome, 'config.toml');
  if (config !== null) fs.writeFileSync(configPath, config, 'utf8');
  const bin = installFakeCodex(root, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('codex-cli 0.177.1');
else if (args[0] === 'login' && args[1] === 'status') console.log('Logged in using ChatGPT');
else if (args[0] === 'sandbox') {
  if (args.some((arg) => arg.includes('sandbox-pythonutf8='))) {
    console.log('llm-bridge-sandbox-pythonutf8=1\\nllm-bridge-sandbox-no-python');
  } else console.log('llm-bridge-sandbox-ok');
} else if (args[0] === 'exec' && args.includes('-o')) {
  for await (const chunk of process.stdin) { /* Drain the worker's prompt before answering. */ }
  const result = args[args.indexOf('-o') + 1];
  fs.writeFileSync(path.join(path.dirname(result), 'received-argv.json'), JSON.stringify(args), 'utf8');
  fs.writeFileSync(result, JSON.stringify({
    outcome: 'done', summary: 'Inspected source.mjs.', changes: [],
    verify_command: 'node --version', verify_passed: true, leftovers: [], report_markdown: 'Inspection completed.',
  }), 'utf8');
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
} else process.exitCode = 90;
`);
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  return {
    root, repo, bin, codexHome, configPath, runs,
    reads: path.join(root, 'reads.txt'),
    snapshot: path.join(root, 'snapshot-argv.json'),
    env: { [pathKey]: [bin, process.env[pathKey]].join(path.delimiter), CODEX_HOME: codexHome,
      LLM_BRIDGE_HOME: home, LLM_BRIDGE_RUNS_ROOT: runs, GIT_CEILING_DIRECTORIES: root },
  };
}

function launch(tree, { agent = 'codex-build', mcp, orderId = 'mcp-fixture', realWorker = false,
  failRead = false, changeAfterSnapshot = false, resume, forbidden = false } = {}) {
  const build = agent === 'codex-build';
  const { argv } = orderInvocation({
    agent, dir: tree.root, advice: build ? 'mechanical' : undefined,
    order: { 'order id': orderId, repository: tree.repo, ...(build ? { scope: 'source.mjs' } : {}),
      ...(agent === 'codex-advisor' ? { phase: 'scope' } : {}), ...(mcp === undefined ? {} : { mcp }),
      ...(resume ? { resume } : {}) },
    task: resume ? 'Finish the previous pass.' : TASKS[agent] ?? 'Inspect source.mjs.',
    questions: agent === 'codex-scout' && !resume ? ['What does source.mjs export?'] : undefined,
    verify: build ? 'node --version' : undefined,
  });
  const snapshotWrapper = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildLaunchSnapshot as original } from ${JSON.stringify(SNAPSHOT)};
export function buildLaunchSnapshot(input) {
  const snapshot = original(input);
  assert.equal(snapshot.codexArgv, snapshot.workerOrder.args);
  fs.writeFileSync(${JSON.stringify(tree.snapshot)}, JSON.stringify(snapshot.codexArgv), 'utf8');
  if (${changeAfterSnapshot}) fs.writeFileSync(${JSON.stringify(tree.configPath)}, ${JSON.stringify(CHANGED)}, 'utf8');
  return snapshot;
}`;
  return mockedLauncher(`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
${realWorker ? '' : launcherProcessMocks({ worker: forbidden ? 'forbidden' : 'spawn', probe: 'marker' })}
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  if (file === ${JSON.stringify(tree.configPath)}) {
    fs.appendFileSync(${JSON.stringify(tree.reads)}, 'read\\n', 'utf8');
    assert.ok(fs.existsSync(${JSON.stringify(tree.runs)}), 'MCP is resolved after launch admission');
    if (${failRead}) throw Object.assign(new Error('private fixture path'), { code: 'EACCES' });
  }
  return read(file, ...args);
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './launch-snapshot.mjs' && context.parentURL === ${JSON.stringify(LAUNCHER)}) {
      return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(snapshotWrapper)}), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
`, argv, tree.env, tree.repo);
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const readCount = (tree) => fs.existsSync(tree.reads) ? fs.readFileSync(tree.reads, 'utf8').trimEnd().split('\n').length : 0;
const mcpRows = (reply) => reply.split(/\r?\n/).filter((line) => line.startsWith('MCP:'));

function startedRun(tree, output) {
  assert.ifError(output.error);
  assert.equal(output.status, 0, output.stderr || output.stdout);
  const dir = firstStdoutReceiptDir(output.stdout);
  assert.ok(dir, output.stdout);
  const worker = readJson(path.join(dir, 'worker.json'));
  assert.deepEqual(worker.args, readJson(tree.snapshot));
  return { dir, worker };
}

async function buildReply(tree, options) {
  const { dir, worker } = startedRun(tree, launch(tree, { ...options, realWorker: true }));
  const replyPath = path.join(dir, 'reply.txt');
  const deadline = Date.now() + 15_000;
  while (!fs.existsSync(replyPath) && Date.now() < deadline) await delay(25);
  assert.ok(fs.existsSync(replyPath), 'the worker did not publish a reply');
  const reply = fs.readFileSync(replyPath, 'utf8');
  assert.match(reply, /^OK\b/, reply);
  const standIn = path.join(tree.bin, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  assert.equal(fs.realpathSync.native(worker.codex.executable), fs.realpathSync.native(standIn));
  assert.deepEqual(readJson(path.join(dir, 'received-argv.json')), worker.args);
  assert.equal(readCount(tree), 1);
  return { dir, reply, args: worker.args };
}

test('a fresh build freezes the exact override through worker.json and the platform stand-in', async () => {
  const tree = fixture();
  const { dir, reply, args } = await buildReply(tree, { mcp: 'browser', changeAfterSnapshot: true });
  const index = args.indexOf(OVERRIDE);
  assert.ok(index > 0, JSON.stringify(args));
  assert.equal(args[index - 1], '-c');
  assert.equal(args.filter((arg) => arg.startsWith('mcp_servers=')).length, 1);
  assert.equal(fs.readFileSync(tree.configPath, 'utf8'), CHANGED);
  assert.deepEqual(mcpRows(reply), []);

  const attached = launch(tree, { mcp: 'with space', forbidden: true });
  assert.equal(attached.status, 0, attached.stderr || attached.stdout);
  assert.ok(attached.stdout.includes(`ATTACH=${dir} order-id=mcp-fixture`), attached.stdout);
  const repeated = launch(tree, { mcp: 'with space', orderId: 'another-id', forbidden: true });
  assert.equal(repeated.status, 2, repeated.stderr || repeated.stdout);
  assert.match(repeated.stderr, /grant-decision|continue:/);
  assert.equal(readCount(tree), 1);
});

for (const [label, config, options, expectedArgs, expectedRows] of [
  ['omitted label', SERVERS, {}, ["mcp_servers={'browser'={enabled=false},'ui.tools'={enabled=false},'with space'={enabled=false}}"], []],
  ['all names kept', SERVERS, { mcp: 'browser, ui.tools, with space' }, [], []],
  ['absent config', null, {}, [], []],
  ['unavailable list', '[mcp_servers]\nbrowser = {}\n', { mcp: 'browser' }, [],
    ['MCP: personal server list unavailable. All personal servers stayed on.']],
  ['unreadable list', SERVERS, { failRead: true }, [],
    ['MCP: personal server list unavailable. All personal servers stayed on.']],
  ['unknown name and unpassable name', SERVERS + "[mcp_servers.'odd%name']\ncommand = 'private-command'\n",
    { mcp: 'Browser, ui.tools, with space' }, ["mcp_servers={'browser'={enabled=false}}"],
    ['MCP: Names from the order missing in configuration: "Browser". Stayed on because their names cannot be passed: "odd%name".']],
]) {
  test(`build with ${label} passes only the resolved overrides and reports attention once`, async () => {
    const { reply, args } = await buildReply(fixture(config), options);
    assert.deepEqual(args.filter((arg) => arg.startsWith('mcp_servers=')), expectedArgs);
    assert.deepEqual(mcpRows(reply), expectedRows);
  });
}

for (const role of ['scout', 'review', 'advisor', 'arbiter']) {
  test(`codex-${role} never reads the personal MCP list and refuses the build-only label`, () => {
    const tree = fixture();
    const agent = `codex-${role}`;
    const refused = launch(tree, { agent, mcp: 'browser', forbidden: true });
    assert.equal(refused.status, 2, refused.stderr || refused.stdout);
    assert.match(refused.stderr, new RegExp(`label "mcp" is not accepted by ${agent}`));
    assert.equal(fs.existsSync(tree.runs), false);
    const { worker } = startedRun(tree, launch(tree, { agent }));
    assert.ok(worker.args.includes('--ignore-user-config'));
    assert.ok(!worker.args.some((arg) => arg.startsWith('mcp_servers=')));
    assert.equal(readCount(tree), 0);
  });
}

test('a resumed thread uses its saved isolation without reading the personal MCP list', () => {
  const tree = fixture();
  const agent = 'codex-advisor';
  const prior = startedRun(tree, launch(tree, { agent }));
  const thread = '01234567-89ab-4cde-8f01-23456789abcd';
  failedThread(tree, { ...prior, status: readJson(path.join(prior.dir, 'status.json')) }, thread);
  const resume = `${path.basename(prior.dir)} — finish the stopped pass`;
  const { worker } = startedRun(tree, launch(tree, { agent, resume }));
  assert.deepEqual(worker.args.slice(0, 3), ['exec', 'resume', thread]);
  assert.ok(worker.args.includes('--ignore-user-config'));
  assert.ok(!worker.args.some((arg) => arg.startsWith('mcp_servers=')));
  assert.equal(readCount(tree), 0);
});

for (const value of ['', ',browser', 'browser,,ui.tools', 'browser,', 'browser, browser', 'brow\x00ser',
  'browser\t', '\tbrowser', 'browser\x85']) {
  test(`malformed MCP list ${JSON.stringify(value)} is refused before admission`, () => {
    const tree = fixture();
    const output = launch(tree, { mcp: value, forbidden: true });
    assert.equal(output.status, 2, output.stderr || output.stdout);
    assert.match(output.stderr, /mcp.*(?:empty value|without empty names, duplicates or control characters)/);
    assert.equal(fs.existsSync(tree.runs), false);
    assert.equal(readCount(tree), 0);
  });
}
