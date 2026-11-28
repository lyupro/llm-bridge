import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.argv[2];
const recordPath = process.env.FAKE_APP_SERVER_REQUESTS;
const home = process.env.CODEX_HOME;
const uuid = 'abcdef12-3456-7890-abcd-ef1234567890';
const account = {
  type: 'chatgpt',
  email: 'fake-recipient@example.test',
  planType: 'fake-private-plan',
  workspaceName: 'Fake Private Workspace',
};
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const diagnostic = `Diagnostic for ${account.email} and ${account.workspaceName} ✓\n`;

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  appendFileSync(recordPath, `${line}\n`, 'utf8');
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    if (mode === 'exit-early') process.exit(0);
    if (mode === 'malformed') {
      process.stdout.write(`!invalid ${account.email} ${account.workspaceName}\n`);
      return;
    }
    if (mode === 'long-line') {
      process.stdout.write(`{"method":"notice","params":"${'é'.repeat(512 * 1024)}`);
      return;
    }
    if (mode === 'missing-response') {
      send({ id: request.id, payload: account });
      return;
    }
    const codexHome = mode === 'wrong-home'
      ? `${home}-${account.workspaceName}`
      : process.env.FAKE_APP_SERVER_REPORTED_HOME ?? home;
    send({ id: request.id, result: { codexHome } });
    return;
  }

  if (request.method === 'account/read') {
    if (mode === 'hang') return;
    if (mode === 'rpc-error') {
      process.stderr.write(diagnostic);
      send({ id: request.id, error: { code: -32001, message: account.workspaceName, data: account } });
      return;
    }
    if (mode === 'bad-shape') {
      send({ id: request.id, result: { account: account.email, workspaceRouting: account.workspaceName } });
      return;
    }
    if (mode === 'server-request') {
      send({ method: 'account/updated', params: {} });
      send({ id: 99, error: { code: -32000, message: 'Unrelated response' } });
      send({ id: request.id, method: 'unknown/server-method', params: {} });
      return;
    }
    sendAccount(request.id);
  } else if (mode === 'server-request' && request.id === 2 &&
      request.error?.code === -32601 && request.error.message === 'Method not found') {
    sendAccount(2);
  }
});

function sendAccount(id) {
  let selectedAccount = account;
  if (mode === 'signed-out') selectedAccount = null;
  if (mode === 'api-key') selectedAccount = { type: 'apiKey' };
  if (mode === 'null-email') selectedAccount = { ...account, email: null };
  if (mode === 'routing-absent') {
    process.stderr.write(diagnostic);
    send({ id, result: { account: selectedAccount } });
    return;
  }
  let chatgptAccountId = uuid;
  if (mode === 'ok-uppercase-uuid') chatgptAccountId = uuid.toUpperCase();
  if (mode === 'non-uuid') chatgptAccountId = `${uuid}\n`;
  const workspaceRouting = ['signed-out', 'api-key', 'no-workspace'].includes(mode) ? null : {
    chatgptAccountId, backendOrigin: 'https://example.test', accountRoutingOverride: false,
  };
  process.stderr.write(diagnostic);
  send({ id, result: { account: selectedAccount, workspaceRouting } });
}

if (mode === 'ignore-eof') {
  // Keep the fake alive after the client's stdin closes so the grace timer must stop it.
  setInterval(() => {}, 1_000);
}
