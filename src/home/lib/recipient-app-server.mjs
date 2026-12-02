/** Reads the signed-in ChatGPT workspace from the App Server of one Codex home. */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { parseJsonText } from './json-file.mjs';
import { stopCodex } from './runner/codex-cmd.mjs';

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_TIMER_MS = 2_147_483_647;
const WORKSPACE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MESSAGES = {
  INPUT: 'Invalid recipient App Server arguments.',
  SPAWN: 'Could not start the recipient App Server.',
  PROTOCOL: 'Invalid recipient App Server protocol message.',
  HOME: 'The recipient App Server reported a different Codex home.',
  RPC: 'The recipient App Server returned an RPC error.',
  SHAPE: 'Invalid recipient App Server result.',
  EXIT: 'The recipient App Server exited before answering.',
  TIMEOUT: 'The recipient App Server deadline passed.',
};

function refusal(kind) {
  return Object.assign(new Error(MESSAGES[kind]), { code: `ERECIPIENTAPP_${kind}` });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function accountSnapshot(result) {
  if (!isRecord(result)) throw refusal('SHAPE');
  const { account, workspaceRouting } = result;
  if (account === null) return { status: 'signed-out' };
  if (!isRecord(account) || typeof account.type !== 'string' || !account.type) throw refusal('SHAPE');
  if (account.type !== 'chatgpt') return { status: 'not-chatgpt', account_type: account.type };
  // The routing member is experimental: a server that omits it has named no workspace either.
  if (workspaceRouting === null || workspaceRouting === undefined) return { status: 'no-workspace' };
  if (!isRecord(workspaceRouting)) throw refusal('SHAPE');
  const { chatgptAccountId } = workspaceRouting;
  if (typeof chatgptAccountId !== 'string' || chatgptAccountId.length !== 36 ||
      !WORKSPACE_UUID.test(chatgptAccountId)) {
    return { status: 'workspace-unrecognized' };
  }
  const { email, planType, workspaceName } = account;
  // Codex 0.172 types a ChatGPT account's email as `string | null`.
  if ((email !== null && typeof email !== 'string') || typeof planType !== 'string' ||
      (workspaceName !== null && typeof workspaceName !== 'string')) {
    throw refusal('SHAPE');
  }
  return {
    status: 'chatgpt', workspace_uuid: chatgptAccountId.toLowerCase(),
    plan_type: planType, workspace_name: workspaceName, email,
  };
}

// Plan_85 D8: email is for display to the operator during enrollment only and must never be persisted.
export async function readRecipientAccount(options) {
  if (!isRecord(options)) throw refusal('INPUT');
  const {
    executablePath, env, codexHome, cwd, clientVersion, timeoutMs = 60_000, exitGraceMs = 10_000,
    spawnChild = spawn, stopChild = stopCodex, platform = process.platform,
  } = options;
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const isAbsolute = (value) => typeof value === 'string' && !value.includes('\0') &&
    paths.isAbsolute(value) && (!windows || paths.parse(value).root.length > 1);
  const comparablePath = (value) => {
    const normalized = paths.resolve(value);
    return windows ? normalized.toLowerCase() : normalized;
  };
  if (![executablePath, codexHome, cwd].every(isAbsolute) ||
      !isRecord(env) || env.CODEX_HOME !== codexHome ||
      typeof clientVersion !== 'string' || !clientVersion ||
      !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS ||
      !Number.isInteger(exitGraceMs) || exitGraceMs < 0 || exitGraceMs > MAX_TIMER_MS ||
      typeof spawnChild !== 'function' || typeof stopChild !== 'function' ||
      typeof platform !== 'string' || !platform) {
    throw refusal('INPUT');
  }

  const deadline = performance.now() + timeoutMs;
  let child;
  try {
    child = spawnChild(executablePath, ['app-server'], {
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env, cwd,
    });
  } catch {
    throw refusal('SPAWN');
  }

  return new Promise((resolve, reject) => {
    let awaitedId = 1;
    let reportedHome;
    let answer;
    let stderrBytes = 0;
    let exited = false;
    let closed = false;
    let settled = false;
    let deadlineTimer;
    let graceTimer;
    let lineParts = [];
    let lineBytes = 0;

    function finish(error, spawnFailed = false) {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      clearTimeout(graceTimer);
      if (!closed) {
        if (!spawnFailed && !exited && child.exitCode == null && child.signalCode == null) {
          // Preserve the fixed refusal even if the stop helper itself fails.
          try { stopChild(child); } catch { try { child.kill(); } catch {} }
        }
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
      if (error) reject(error);
      else resolve(Object.freeze({ ...answer, codex_home: reportedHome, stderr_bytes: stderrBytes }));
    }

    function checkDeadline() {
      if (performance.now() >= deadline) throw refusal('TIMEOUT');
    }

    function send(message) {
      checkDeadline();
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    function receive(line) {
      let message;
      try {
        message = parseJsonText('recipient App Server stdout', line.toString('utf8'));
      } catch {
        // parseJsonText can include raw input in its error. Keep it out of enrollment diagnostics.
        throw refusal('PROTOCOL');
      }
      if (!isRecord(message)) throw refusal('PROTOCOL');
      if (Object.hasOwn(message, 'method')) {
        if (Object.hasOwn(message, 'id') && !child.stdin.writableEnded) {
          send({ id: message.id, error: { code: -32601, message: 'Method not found' } });
        }
        return;
      }
      if (answer || message.id !== awaitedId) return;
      if (Object.hasOwn(message, 'error')) {
        const error = refusal('RPC');
        if (Number.isFinite(message.error?.code)) error.rpcCode = message.error.code;
        throw error;
      }
      if (!Object.hasOwn(message, 'result')) throw refusal('PROTOCOL');
      if (awaitedId === 1) {
        const home = message.result?.codexHome;
        if (!isRecord(message.result) || !isAbsolute(home)) throw refusal('SHAPE');
        if (comparablePath(home) !== comparablePath(codexHome)) throw refusal('HOME');
        reportedHome = home;
        awaitedId = 2;
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'account/read', params: { refreshToken: false } });
        return;
      }

      answer = accountSnapshot(message.result);
      child.stdin.end();
      graceTimer = setTimeout(() => {
        finish(performance.now() >= deadline ? refusal('TIMEOUT') : null);
      }, exitGraceMs);
    }

    function consumeLine() {
      checkDeadline();
      receive(lineParts.length === 1 ? lineParts[0] : Buffer.concat(lineParts, lineBytes));
      lineParts = [];
      lineBytes = 0;
    }

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      try {
        let start = 0;
        while (start < chunk.length) {
          const newline = chunk.indexOf(0x0a, start);
          const end = newline === -1 ? chunk.length : newline;
          lineBytes += end - start;
          if (lineBytes > MAX_LINE_BYTES) throw refusal('PROTOCOL');
          if (end > start) lineParts.push(chunk.subarray(start, end));
          if (newline !== -1) consumeLine();
          start = end + 1;
        }
      } catch (error) {
        finish(error);
      }
    });
    child.stdout.on('end', () => {
      if (settled || !lineBytes) return;
      try { consumeLine(); } catch (error) { finish(error); }
    });
    child.stderr.on('data', (chunk) => { stderrBytes += chunk.length; });
    const onPipeError = () => finish(refusal('PROTOCOL'));
    child.stdout.on('error', onPipeError);
    child.stderr.on('error', onPipeError);
    child.stdin.on('error', (error) => {
      // A child exiting before it reads initialize can break stdin before its exit event.
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') onPipeError();
    });
    child.on('error', () => finish(refusal('SPAWN'), child.pid === undefined));
    child.on('exit', () => { exited = true; });
    // The final response and stderr bytes may still be in the pipes when exit fires.
    child.on('close', () => {
      closed = true;
      if (performance.now() >= deadline) finish(refusal('TIMEOUT'));
      else finish(answer ? null : refusal('EXIT'));
    });
    deadlineTimer = setTimeout(() => finish(refusal('TIMEOUT')), Math.ceil(deadline - performance.now()));
    try {
      send({
        id: 1, method: 'initialize',
        params: {
          clientInfo: { name: 'llm-bridge', version: clientVersion },
          capabilities: { experimentalApi: true },
        },
      });
    } catch (error) {
      finish(error);
    }
  });
}
