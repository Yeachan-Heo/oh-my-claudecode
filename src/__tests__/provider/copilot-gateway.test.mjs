/* global process, Buffer, URL, setTimeout */
// Copilot provider gateway (scripts/provider/provider-copilot.mjs): the commands, the loopback gateway that speaks OpenAI
// Chat Completions, and the provider profile that login writes. The Python adapter is replaced by a fake interpreter (a
// Node script named by OMC_COPILOT_PYTHON) that answers from a scripted file and records every request; no test reaches
// GitHub or Copilot.
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { PassThrough, Writable } from 'node:stream';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { fakeKeyFile, makeTmp, runNode, waitProcessGone } from './_helpers.mjs';
import { gatewayDir, main, startGateway } from '../../../scripts/provider/provider-copilot.mjs';

const require = createRequire(import.meta.url);
const { loadProfile } = require('../../../scripts/provider/lib/profile.cjs');
const GATEWAY = fileURLToPath(new URL('../../../scripts/provider/provider-copilot.mjs', import.meta.url));
const PROXY = fileURLToPath(new URL('../../../scripts/provider/provider-proxy.mjs', import.meta.url));
// The fake adapter is an extension-less Node script that runs directly, so the file is Unix-only.
const describeUnix = process.platform === 'win32' ? describe.skip : describe;

// Fake adapter: reads one request line on stdin, appends it to the log, then prints the scripted answer lines for its operation.
// A scripted line { hang: true } keeps the process alive until it is killed, as a turn that never answers.
function fakeAdapter(dir, scriptFile, logFile) {
  const file = join(dir, 'fake-python');
  writeFileSync(file, `#!/usr/bin/env node
const fs = require('node:fs');
const request = JSON.parse(fs.readFileSync(0, 'utf8').split('\\n')[0]);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  request,
  pid: process.pid,
  env: {
    GH_TOKEN: process.env.GH_TOKEN ?? null, COPILOT_PROVIDER_BASE_URL: process.env.COPILOT_PROVIDER_BASE_URL ?? null, SDK: process.env.OMC_COPILOT_SDK_DIR ?? null,
    HTTPS_PROXY: process.env.HTTPS_PROXY ?? null, NO_PROXY: process.env.NO_PROXY ?? null, SSL_CERT_FILE: process.env.SSL_CERT_FILE ?? null,
  },
}) + '\\n');
const scripted = JSON.parse(fs.readFileSync(${JSON.stringify(scriptFile)}, 'utf8'));
(async () => {
for (const line of scripted[request.operation] ?? [{ error: 'no scripted answer', status: 500 }]) {
  if (line.hang === true) {
    setInterval(() => {}, 1000);
    break;
  }
  if (line.delayMs !== undefined) {
    await new Promise((done) => setTimeout(done, line.delayMs));
    continue;
  }
  process.stdout.write(JSON.stringify(line) + '\\n');
}
})();
`);
  chmodSync(file, 0o755);
  return file;
}

const SIGNED_IN = { result: { authenticated: true, login: 'u' } };
const MODELS = { result: { status: { authenticated: true, login: 'u' }, models: [{ slug: 'gpt-x', name: 'GPT X' }] } };
const PING = { result: { text: 'hi', tool_calls: [], usage: { input_tokens: 12, output_tokens: 3 }, finish: 'stop' } };

function setup() {
  const t = makeTmp('copilot-gateway-');
  const scriptFile = join(t.dir, 'script.json');
  const logFile = join(t.dir, 'adapter.log');
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: t.home,
    OMC_PROVIDER_PROFILES_FILE: join(t.dir, 'providers.jsonc'),
    OMC_PROVIDER_STATE_DIR: join(t.dir, 'state'),
    OMC_COPILOT_GATEWAY: '1',
    OMC_COPILOT_PYTHON: fakeAdapter(t.dir, scriptFile, logFile),
  };
  const script = (answers) => writeFileSync(scriptFile, JSON.stringify(answers));
  const adapterRequests = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { t, env, script, adapterRequests, logFile };
}

function httpCall(gw, { method = 'POST', path = '/v1/chat/completions', token = gw.token, host = `127.0.0.1:${gw.port}`, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { host };
    if (token) headers.authorization = `Bearer ${token}`;
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port: gw.port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const chat = (extra = {}) => ({ model: 'gpt-x', messages: [{ role: 'user', content: 'ping' }], ...extra });

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(check, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

// Server-sent event payloads of a Chat Completions stream, without the [DONE] line.
const dataEvents = (text) => text.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]').map((line) => JSON.parse(line.slice(6)));
// The text of an Anthropic stream as Claude Code gets it.
const anthropicText = (text) => text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)))
  .filter((event) => event.delta?.type === 'text_delta').map((event) => event.delta.text).join('');
const rawProfiles = (s) => JSON.parse(readFileSync(s.env.OMC_PROVIDER_PROFILES_FILE, 'utf8'));
const writeRawProfiles = (s, doc) => writeFileSync(s.env.OMC_PROVIDER_PROFILES_FILE, JSON.stringify(doc, null, 2));
// The provider proxy keeps its state under the provider state directory, as provider-proxy.mjs does for a profile.
const proxyDirOf = (s) => join(s.env.OMC_PROVIDER_STATE_DIR, 'proxy');
const stopProxy = (s) => runNode(PROXY, ['stop', '--state-dir', proxyDirOf(s)], { env: s.env });

// A loopback port that nothing listens on right now.
function freePort() {
  return new Promise((done, fail) => {
    const server = net.createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

// One Anthropic Messages request to the provider proxy, streamed, with the proxy's client token.
function proxyMessage(port, token, text) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ model: 'gpt-x', max_tokens: 64, stream: true, messages: [{ role: 'user', content: text }] });
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/messages',
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

describeUnix('provider-copilot commands', () => {
  it('is off unless OMC_COPILOT_GATEWAY=1', () => {
    const s = setup();
    const run = runNode(GATEWAY, ['status'], { env: { ...s.env, OMC_COPILOT_GATEWAY: '' } });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('OMC_COPILOT_GATEWAY');
    expect(s.adapterRequests()).toEqual([]);
    s.t.cleanup();
  });

  it('status prints the signed-in login and exits 0', () => {
    const s = setup();
    s.script({ status: [SIGNED_IN] });
    const run = runNode(GATEWAY, ['status'], { env: s.env });
    expect(run.status).toBe(0);
    expect(run.stdout.split('\n')[0]).toBe('u');
    s.t.cleanup();
  });

  it('status exits 1 and says so when no one is signed in', () => {
    const s = setup();
    s.script({ status: [{ result: { authenticated: false, login: '' } }] });
    const run = runNode(GATEWAY, ['status'], { env: s.env });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('not signed in');
    s.t.cleanup();
  });

  it('login prints the device address and code, and exits 0 with --allow-plaintext', () => {
    const s = setup();
    s.script({
      login: [{ login: { url: 'https://github.com/login/device', code: 'ABCD-1234' } }, SIGNED_IN],
    });
    const run = runNode(GATEWAY, ['login', '--allow-plaintext'], { env: s.env });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('https://github.com/login/device');
    expect(run.stdout).toContain('ABCD-1234');
    expect(s.adapterRequests()[0].request).toEqual({ operation: 'login', allow_plaintext: true });
    s.t.cleanup();
  });

  it('login refuses a verification address other than the GitHub device login page', () => {
    const s = setup();
    s.script({ login: [{ login: { url: 'https://evil.test/device', code: 'ABCD-1234' } }] });
    const run = runNode(GATEWAY, ['login', '--allow-plaintext'], { env: s.env });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('unexpected GitHub verification address');
    s.t.cleanup();
  });

  it('login without a terminal and without --allow-plaintext exits 2 before the adapter starts', () => {
    const s = setup();
    s.script({ login: [SIGNED_IN] });
    const run = runNode(GATEWAY, ['login'], { env: s.env });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('--allow-plaintext');
    expect(s.adapterRequests()).toEqual([]);
    s.t.cleanup();
  });

  it('logout reports that the account is signed out', () => {
    const s = setup();
    s.script({ logout: [{ result: { authenticated: false, login: '' } }] });
    const run = runNode(GATEWAY, ['logout'], { env: s.env });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('signed out');
    s.t.cleanup();
  });

  it('models prints the model ids the adapter lists', () => {
    const s = setup();
    s.script({ models: [MODELS] });
    const run = runNode(GATEWAY, ['models'], { env: s.env });
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('gpt-x');
    s.t.cleanup();
  });

  it('passes the GitHub token variables to the adapter and drops BYOK overrides', () => {
    const s = setup();
    s.script({ status: [SIGNED_IN] });
    const run = runNode(GATEWAY, ['status'], {
      env: { ...s.env, GH_TOKEN: 'tok-gh', COPILOT_PROVIDER_BASE_URL: 'https://byok.example.test' },
    });
    expect(run.status).toBe(0);
    const [seen] = s.adapterRequests();
    expect(seen.env.GH_TOKEN).toBe('tok-gh');
    expect(seen.env.COPILOT_PROVIDER_BASE_URL).toBeNull();
    expect(seen.env.SDK).toBe(join(s.env.OMC_PROVIDER_STATE_DIR, 'gateway', 'copilot-sdk'));
    s.t.cleanup();
  });

  it('forwards the proxy and CA variables to the adapter, and still drops the BYOK overrides', () => {
    const s = setup();
    s.script({ status: [SIGNED_IN] });
    const run = runNode(GATEWAY, ['status'], {
      env: {
        ...s.env,
        HTTPS_PROXY: 'http://proxy.example.test:3128',
        NO_PROXY: 'localhost',
        SSL_CERT_FILE: '/etc/ssl/corporate-ca.pem',
        COPILOT_PROVIDER_BASE_URL: 'https://byok.example.test',
      },
    });
    expect(run.status).toBe(0);
    const [seen] = s.adapterRequests();
    expect(seen.env.HTTPS_PROXY).toBe('http://proxy.example.test:3128');
    expect(seen.env.NO_PROXY).toBe('localhost');
    expect(seen.env.SSL_CERT_FILE).toBe('/etc/ssl/corporate-ca.pem');
    expect(seen.env.COPILOT_PROVIDER_BASE_URL).toBeNull();
    s.t.cleanup();
  });

  it('stop reports that no gateway runs when there is no pid record', () => {
    const s = setup();
    const run = runNode(GATEWAY, ['stop'], { env: s.env });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('not running');
    s.t.cleanup();
  });

  it('serve writes its start error to the gateway log when the port is taken', async () => {
    const s = setup();
    const gw = await startGateway({ dir: gatewayDir(s.env), port: 0, env: s.env, python: s.env.OMC_COPILOT_PYTHON });
    try {
      const run = runNode(GATEWAY, ['serve', '--port', String(gw.port)], { env: s.env });
      expect(run.status).toBe(1);
      expect(readFileSync(join(gatewayDir(s.env), 'gateway.log'), 'utf8')).toContain('EADDRINUSE');
    } finally {
      await gw.close();
      s.t.cleanup();
    }
  });
});

describeUnix('gateway: Chat Completions over loopback', () => {
  let s;
  let gw;

  beforeAll(async () => {
    s = setup();
    gw = await startGateway({ dir: gatewayDir(s.env), port: 0, env: s.env, python: s.env.OMC_COPILOT_PYTHON });
  });

  afterAll(async () => {
    await gw.close();
    s.t.cleanup();
  });

  it('answers a plain turn with content, finish_reason and prompt_tokens', async () => {
    s.script({ call: [PING] });
    const res = await httpCall(gw, { body: chat() });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.text);
    expect(body.choices[0].message.content).toBe('hi');
    expect(body.choices[0].finish_reason).toBe('stop');
    expect(body.usage.prompt_tokens).toBe(12);
    const sent = s.adapterRequests().at(-1).request;
    expect(sent.items).toEqual([{ role: 'user', content: 'ping' }]);
    expect(sent.model).toBe('gpt-x');
  });

  it('refuses a missing client token with 401 and a foreign Host header with 403', async () => {
    expect((await httpCall(gw, { token: null, body: chat() })).status).toBe(401);
    expect((await httpCall(gw, { host: 'evil.test', body: chat() })).status).toBe(403);
  });

  it('refuses a wrong client token with 401, also one of the same length, and a good token on an unknown path with 404', async () => {
    const sameLength = (gw.token[0] === 'x' ? 'y' : 'x') + gw.token.slice(1);
    expect((await httpCall(gw, { token: 'wrong-token', body: chat() })).status).toBe(401);
    expect((await httpCall(gw, { token: sameLength, body: chat() })).status).toBe(401);
    expect((await httpCall(gw, { path: '/v1/unknown', body: chat() })).status).toBe(404);
  });

  it('returns tool calls in Chat Completions shape and sends the declarations without handlers', async () => {
    s.script({
      call: [{ result: { text: '', tool_calls: [{ id: 'c1', name: 'Bash', arguments: { command: 'ls' } }], usage: { input_tokens: 5, output_tokens: 2 }, finish: 'stop' } }],
    });
    const tools = [{ type: 'function', function: { name: 'Bash', description: 'run', parameters: { type: 'object' } } }];
    const res = await httpCall(gw, { body: chat({ tools }) });
    const choice = JSON.parse(res.text).choices[0];
    expect(choice.message.tool_calls[0].id).toBe('c1');
    expect(choice.message.tool_calls[0].function.arguments).toBe('{"command":"ls"}');
    expect(choice.finish_reason).toBe('tool_calls');
    expect(s.adapterRequests().at(-1).request.tools).toEqual([{ name: 'Bash', description: 'run', parameters: { type: 'object' } }]);
  });

  it('sends the assistant tool call and the tool result of the next turn in the same shape', async () => {
    s.script({ call: [PING] });
    const messages = [
      { role: 'user', content: 'list' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'a.txt' },
    ];
    const res = await httpCall(gw, { body: chat({ messages }) });
    expect(res.status).toBe(200);
    expect(s.adapterRequests().at(-1).request.items).toEqual(messages);
  });

  it('answers a malformed body with 400', async () => {
    expect((await httpCall(gw, { body: { model: 'gpt-x' } })).status).toBe(400);
  });

  it('relays an adapter refusal with its status and fixed text', async () => {
    s.script({ call: [{ error: 'Not signed in with GitHub Copilot. Run login.', status: 401 }] });
    const res = await httpCall(gw, { body: chat() });
    expect(res.status).toBe(401);
    expect(JSON.parse(res.text).error.message).toContain('Not signed in');
  });

  it('keeps the adapter status: 400 for a missing SDK, 502 for a transient failure', async () => {
    s.script({ call: [{ error: 'The Copilot SDK is not installed.', status: 400 }] });
    expect((await httpCall(gw, { body: chat() })).status).toBe(400);
    s.script({ call: [{ error: 'Copilot could not complete the request.', status: 502 }] });
    expect((await httpCall(gw, { body: chat() })).status).toBe(502);
  });

  it('lists the models of the adapter in OpenAI shape', async () => {
    s.script({ models: [MODELS] });
    const res = await httpCall(gw, { method: 'GET', path: '/v1/models', body: undefined });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).data[0].id).toBe('gpt-x');
  });

  it('gives a streamed turn the real status when the adapter refuses before any output', async () => {
    s.script({ call: [{ error: 'Not signed in with GitHub Copilot. Run login.', status: 401 }] });
    const res = await httpCall(gw, { body: chat({ stream: true }) });
    expect(res.status).toBe(401);
    expect(JSON.parse(res.text).error.message).toContain('Not signed in');
  });

  it('streams tool calls as SSE tool_calls chunks and finishes with finish_reason tool_calls', async () => {
    s.script({
      call: [{ result: { text: '', tool_calls: [{ id: 'c2', name: 'Bash', arguments: { command: 'pwd' } }], usage: { input_tokens: 4, output_tokens: 1 }, finish: 'stop' } }],
    });
    const tools = [{ type: 'function', function: { name: 'Bash', description: 'run', parameters: { type: 'object' } } }];
    const res = await httpCall(gw, { body: chat({ stream: true, tools }) });
    expect(res.status).toBe(200);
    const events = res.text.split('\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]').map((line) => JSON.parse(line.slice(6)));
    const calls = events.flatMap((event) => event.choices[0].delta.tool_calls ?? []);
    expect(calls[0]).toMatchObject({ index: 0, id: 'c2', type: 'function', function: { name: 'Bash', arguments: '{"command":"pwd"}' } });
    expect(events.at(-1).choices[0].finish_reason).toBe('tool_calls');
    expect(res.text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('ends a stream with an error event when the adapter fails after the first delta', async () => {
    s.script({ call: [{ delta: 'Hel' }, { error: 'Copilot could not complete the request.', status: 502 }] });
    const res = await httpCall(gw, { body: chat({ stream: true }) });
    expect(res.status).toBe(200);
    const events = dataEvents(res.text);
    expect(events.some((event) => event.choices?.[0]?.delta?.content === 'Hel')).toBe(true);
    expect(events.find((event) => event.error !== undefined)).toEqual({ error: { message: 'Copilot could not complete the request.', type: 'api_error' } });
    expect(events.some((event) => event.choices?.[0]?.finish_reason)).toBe(false);
    expect(res.text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('sends the 200 status and an SSE comment while a turn is silent, then the answer', async () => {
    const own = setup();
    const keepAliveGw = await startGateway({ dir: gatewayDir(own.env), port: 0, env: own.env, python: own.env.OMC_COPILOT_PYTHON, keepAliveMs: 50 });
    try {
      own.script({ call: [{ delayMs: 400 }, { delta: 'hi' }, { result: { text: 'hi', tool_calls: [], usage: { input_tokens: 1, output_tokens: 1 }, finish: 'stop' } }] });
      const res = await httpCall(keepAliveGw, { body: chat({ stream: true }) });
      expect(res.status).toBe(200);
      expect(res.text.indexOf(': ping')).toBeGreaterThan(-1);
      expect(res.text.indexOf(': ping')).toBeLessThan(res.text.indexOf('"content":"hi"'));
      expect(res.text.trimEnd().endsWith('data: [DONE]')).toBe(true);
    } finally {
      await keepAliveGw.close();
      own.t.cleanup();
    }
  });

  it('stops the adapter when the client disconnects before the answer', async () => {
    s.script({ call: [{ hang: true }] });
    const before = s.adapterRequests().length;
    let pid = 0;
    try {
      const req = http.request({
        host: '127.0.0.1',
        port: gw.port,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { host: `127.0.0.1:${gw.port}`, authorization: `Bearer ${gw.token}`, 'content-type': 'application/json' },
      });
      req.on('error', () => {});
      req.end(JSON.stringify(chat()));
      // Only the adapter run of this request counts: an earlier run of the shared gateway has already exited.
      pid = await waitFor(() => (s.adapterRequests().length > before ? s.adapterRequests().at(-1).pid : 0));
      expect(pid).toBeGreaterThan(0);
      req.destroy();
      expect(await waitFor(() => !alive(pid))).toBe(true);
    } finally {
      if (pid > 0 && alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });
});

describeUnix('gateway: streaming, profile and start', () => {
  it('streams the text deltas as Chat Completions SSE and ends with [DONE]', async () => {
    const s = setup();
    const gw = await startGateway({ dir: gatewayDir(s.env), port: 0, env: s.env, python: s.env.OMC_COPILOT_PYTHON });
    s.script({
      call: [
        { delta: 'Hel' },
        { delta: 'lo' },
        { result: { text: 'Hello', tool_calls: [], usage: { input_tokens: 1, output_tokens: 2 }, finish: 'stop' } },
      ],
    });
    const res = await httpCall(gw, { body: chat({ stream: true }) });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const lines = res.text.split('\n').filter((line) => line.startsWith('data: '));
    expect(lines.at(-1)).toBe('data: [DONE]');
    const text = lines
      .slice(0, -1)
      .map((line) => JSON.parse(line.slice(6)).choices[0].delta.content ?? '')
      .join('');
    expect(text).toBe('Hello');
    await gw.close();
    s.t.cleanup();
  });

  it('login writes the copilot profile that loads, with the client token file at mode 0600', async () => {
    const s = setup();
    s.script({ login: [{ login: { url: 'https://github.com/login/device', code: 'ABCD-1234' } }, SIGNED_IN], status: [SIGNED_IN] });
    const run = runNode(GATEWAY, ['login', '--allow-plaintext', '--port', '33999', '--opus', 'big-one'], { env: s.env });
    expect(run.status).toBe(0);
    const profile = loadProfile(s.env, { name: 'copilot' }).profile;
    expect(profile.baseUrl).toBe('http://127.0.0.1:33999/v1');
    expect(profile.models.opus).toEqual({ id: 'big-one', wireApi: 'chat-completions' });
    expect(profile.models.haiku).toEqual({ id: 'auto', wireApi: 'chat-completions' });
    const tokenFile = profile.accounts[0].key.file;
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    s.t.cleanup();
  });

  it('a login without flags keeps the port, the model ids and a hand-set contextWindow of the copilot profile', () => {
    const s = setup();
    s.script({ login: [{ login: { url: 'https://github.com/login/device', code: 'ABCD-1234' } }, SIGNED_IN] });
    expect(runNode(GATEWAY, ['login', '--allow-plaintext', '--port', '40001', '--opus', 'gpt-5'], { env: s.env }).status).toBe(0);
    const doc = JSON.parse(readFileSync(s.env.OMC_PROVIDER_PROFILES_FILE, 'utf8'));
    doc.profiles.copilot.contextWindow = 128000;
    writeFileSync(s.env.OMC_PROVIDER_PROFILES_FILE, JSON.stringify(doc, null, 2));
    s.script({ login: [{ login: { url: 'https://github.com/login/device', code: 'ABCD-1234' } }, SIGNED_IN] });
    expect(runNode(GATEWAY, ['login', '--allow-plaintext'], { env: s.env }).status).toBe(0);
    const profile = loadProfile(s.env, { name: 'copilot' }).profile;
    expect(profile.baseUrl).toBe('http://127.0.0.1:40001/v1');
    expect(profile.models.opus.id).toBe('gpt-5');
    expect(profile.contextWindow).toBe(128000);
    s.t.cleanup();
  });
});

describeUnix('gateway: profile merge, start and stop', () => {
  const LOGIN_OK = { login: { url: 'https://github.com/login/device', code: 'ABCD-1234' } };
  const ANSWER = [{ delta: 'Hel' }, { delta: 'lo' }, { result: { text: 'Hello', tool_calls: [], usage: { input_tokens: 3, output_tokens: 2 }, finish: 'stop' } }];

  it('answers 400, not 5xx, when the adapter cannot start, because the proxy retries every 5xx', async () => {
    const s = setup();
    const gw = await startGateway({ dir: gatewayDir(s.env), port: 0, env: s.env, python: join(s.t.dir, 'no-such-python') });
    try {
      const res = await httpCall(gw, { body: chat() });
      expect(res.status).toBe(400);
      expect(JSON.parse(res.text).error.message).toContain('could not start');
    } finally {
      await gw.close();
      s.t.cleanup();
    }
  });

  it('a second login keeps the proxy section of the copilot profile and the port of the first', () => {
    const s = setup();
    s.script({ login: [LOGIN_OK, SIGNED_IN] });
    expect(runNode(GATEWAY, ['login', '--allow-plaintext', '--port', '40003'], { env: s.env }).status).toBe(0);
    const doc = rawProfiles(s);
    doc.profiles.copilot.proxy = { maxConcurrency: 7 };
    writeRawProfiles(s, doc);
    s.script({ login: [LOGIN_OK, SIGNED_IN] });
    expect(runNode(GATEWAY, ['login', '--allow-plaintext'], { env: s.env }).status).toBe(0);
    const after = rawProfiles(s).profiles.copilot;
    expect(after.proxy).toEqual({ maxConcurrency: 7, retryMaxAttempts: 3 });
    expect(after.baseUrl).toBe('http://127.0.0.1:40003/v1');
    s.t.cleanup();
  });

  it('login gives the copilot profile a finite proxy.retryMaxAttempts, and keeps the limit the profile sets, 0 included', () => {
    const s = setup();
    s.script({ login: [LOGIN_OK, SIGNED_IN] });
    expect(runNode(GATEWAY, ['login', '--allow-plaintext', '--port', '40006'], { env: s.env }).status).toBe(0);
    expect(rawProfiles(s).profiles.copilot.proxy).toEqual({ retryMaxAttempts: 3 });
    expect(loadProfile(s.env, { name: 'copilot' }).profile.proxy.retryMaxAttempts).toBe(3);
    const doc = rawProfiles(s);
    doc.profiles.copilot.proxy = { retryMaxAttempts: 0, maxConcurrency: 7 };
    writeRawProfiles(s, doc);
    s.script({ login: [LOGIN_OK, SIGNED_IN] });
    expect(runNode(GATEWAY, ['login', '--allow-plaintext'], { env: s.env }).status).toBe(0);
    expect(rawProfiles(s).profiles.copilot.proxy).toEqual({ retryMaxAttempts: 0, maxConcurrency: 7 });
    s.t.cleanup();
  });

  it('a login beside the only profile makes that profile the default', () => {
    const s = setup();
    writeRawProfiles(s, { profiles: { acme: { baseUrl: 'https://acme.example.test/v1', apiKey: { file: fakeKeyFile(s.t.dir) }, models: { opus: { id: 'acme-opus' }, sonnet: { id: 'acme-sonnet' } } } } });
    s.script({ login: [LOGIN_OK, SIGNED_IN] });
    expect(runNode(GATEWAY, ['login', '--allow-plaintext', '--port', '40004'], { env: s.env }).status).toBe(0);
    expect(rawProfiles(s).defaultProfile).toBe('acme');
    expect(loadProfile(s.env).profile.baseUrl).toBe('https://acme.example.test/v1');
    expect(loadProfile(s.env, { name: 'copilot' }).profile.baseUrl).toBe('http://127.0.0.1:40004/v1');
    s.t.cleanup();
  });

  it('answering no to the file question stops the login before the device code', async () => {
    const s = setup();
    s.script({ login: [LOGIN_OK, SIGNED_IN] });
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.end('n\n');
    let stderr = '';
    const sink = new Writable({ write: (_chunk, _enc, done) => done() });
    const errors = new Writable({ write: (chunk, _enc, done) => { stderr += chunk; done(); } });
    const status = await main(['login'], { env: s.env, stdin, stdout: sink, stderr: errors });
    expect(status).toBe(1);
    expect(stderr).toContain('did not agree');
    expect(s.adapterRequests()).toEqual([]);
    s.t.cleanup();
  });

  it('logout fails and keeps the status when the adapter still reports a signed-in account', () => {
    const s = setup();
    s.script({ login: [LOGIN_OK, SIGNED_IN], logout: [{ result: { authenticated: true, login: 'u' } }] });
    expect(runNode(GATEWAY, ['login', '--allow-plaintext', '--port', '40005'], { env: s.env }).status).toBe(0);
    const logout = runNode(GATEWAY, ['logout'], { env: s.env });
    expect(logout.status).toBe(1);
    expect(logout.stdout).not.toContain('signed out');
    expect(logout.stderr).toContain('environment variable');
    const status = JSON.parse(readFileSync(join(gatewayDir(s.env), 'copilot-status.json'), 'utf8'));
    expect(status.authenticated).toBe(true);
    s.t.cleanup();
  });

  it('stop leaves a process alone when the pid record does not name a running gateway, and removes the record', async () => {
    const s = setup();
    const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const dir = gatewayDir(s.env);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'gateway.pid'), `${foreign.pid}\n${await freePort()}\n`);
      const run = runNode(GATEWAY, ['stop'], { env: s.env });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('nothing was stopped');
      expect(alive(foreign.pid)).toBe(true);
      expect(existsSync(join(dir, 'gateway.pid'))).toBe(false);
    } finally {
      foreign.kill('SIGKILL');
      s.t.cleanup();
    }
  });

  it('start runs the gateway and the proxy on the profile port; a second start is already running; stop ends the gateway', async () => {
    const s = setup();
    const gatewayPort = await freePort();
    const proxyPort = await freePort();
    s.script({ login: [LOGIN_OK, SIGNED_IN], call: ANSWER });
    try {
      expect(runNode(GATEWAY, ['login', '--allow-plaintext', '--port', String(gatewayPort), '--opus', 'gpt-x'], { env: s.env }).status).toBe(0);
      const doc = rawProfiles(s);
      doc.profiles.copilot.proxy = { port: proxyPort };
      writeRawProfiles(s, doc);
      const started = runNode(GATEWAY, ['start'], { env: s.env, timeoutMs: 60000 });
      expect(started.status).toBe(0);
      expect(started.stdout).toContain(`gateway started on 127.0.0.1:${gatewayPort}`);
      expect(runNode(GATEWAY, ['start'], { env: s.env, timeoutMs: 60000 }).stdout).toContain('gateway already running');
      const token = readFileSync(join(proxyDirOf(s), 'client-token'), 'utf8').trim();
      const res = await proxyMessage(proxyPort, token, 'ping');
      expect(res.status).toBe(200);
      expect(res.text).toContain('event: message_stop');
      expect(anthropicText(res.text)).toBe('Hello');
      const pid = Number(readFileSync(join(gatewayDir(s.env), 'gateway.pid'), 'utf8').split('\n')[0]);
      expect(runNode(GATEWAY, ['stop'], { env: s.env }).stdout).toContain('gateway stopped');
      expect(await waitProcessGone(pid)).toBe(true);
      expect(existsSync(join(gatewayDir(s.env), 'gateway.pid'))).toBe(false);
    } finally {
      runNode(GATEWAY, ['stop'], { env: s.env });
      stopProxy(s);
      s.t.cleanup();
    }
  }, 120000);

  it('start --port writes the new port into the profile before the proxy starts, and the proxy answers from it', async () => {
    const s = setup();
    const loginPort = await freePort();
    const gatewayPort = await freePort();
    const proxyPort = await freePort();
    s.script({ login: [LOGIN_OK, SIGNED_IN], call: ANSWER });
    try {
      expect(runNode(GATEWAY, ['login', '--allow-plaintext', '--port', String(loginPort), '--opus', 'gpt-x'], { env: s.env }).status).toBe(0);
      const doc = rawProfiles(s);
      doc.profiles.copilot.proxy = { port: proxyPort };
      writeRawProfiles(s, doc);
      const started = runNode(GATEWAY, ['start', '--port', String(gatewayPort)], { env: s.env, timeoutMs: 60000 });
      expect(started.status).toBe(0);
      expect(rawProfiles(s).profiles.copilot.baseUrl).toBe(`http://127.0.0.1:${gatewayPort}/v1`);
      const token = readFileSync(join(proxyDirOf(s), 'client-token'), 'utf8').trim();
      const res = await proxyMessage(proxyPort, token, 'ping');
      expect(anthropicText(res.text)).toBe('Hello');
    } finally {
      runNode(GATEWAY, ['stop'], { env: s.env });
      stopProxy(s);
      s.t.cleanup();
    }
  }, 120000);

  it('start on a port that another service holds fails, and the copilot profile keeps its port', async () => {
    const s = setup();
    const loginPort = await freePort();
    const busy = net.createServer();
    await new Promise((done) => busy.listen(0, '127.0.0.1', done));
    try {
      s.script({ login: [LOGIN_OK, SIGNED_IN] });
      expect(runNode(GATEWAY, ['login', '--allow-plaintext', '--port', String(loginPort), '--opus', 'gpt-x'], { env: s.env }).status).toBe(0);
      const before = rawProfiles(s).profiles.copilot;
      const started = runNode(GATEWAY, ['start', '--port', String(busy.address().port)], { env: s.env, timeoutMs: 60000 });
      expect(started.status).toBe(1);
      expect(started.stderr).toContain('the gateway did not start');
      expect(rawProfiles(s).profiles.copilot).toEqual(before);
    } finally {
      busy.close();
      s.t.cleanup();
    }
  }, 120000);
});

describeUnix('gateway: context window and call counter', () => {
  let s;
  let gw;

  beforeAll(async () => {
    s = setup();
    s.script({ login: [{ login: { url: 'https://github.com/login/device', code: 'ABCD-1234' } }, SIGNED_IN], status: [SIGNED_IN], models: [MODELS] });
    runNode(GATEWAY, ['login', '--allow-plaintext', '--opus', 'gpt-x'], { env: s.env });
    gw = await startGateway({ dir: gatewayDir(s.env), port: 0, env: s.env, python: s.env.OMC_COPILOT_PYTHON });
  });

  afterAll(async () => {
    await gw.close();
    s.t.cleanup();
  });

  it('counts every answered call and keeps the last measured window per model', async () => {
    s.script({ call: [{ result: { ...PING.result, context_window: 128000 } }], models: [MODELS] });
    for (let i = 0; i < 3; i++) expect((await httpCall(gw, { body: chat() })).status).toBe(200);
    const listed = JSON.parse((await httpCall(gw, { method: 'GET', path: '/v1/models', body: undefined })).text);
    expect(listed.data[0].context_window).toBe(128000);
    const status = JSON.parse(readFileSync(join(gatewayDir(s.env), 'copilot-status.json'), 'utf8'));
    expect(status.calls).toBe(3);
    expect(status.models['gpt-x'].tokenLimit).toBe(128000);
  });

  it('status warns when the profile window is larger than the measured window, with both numbers', () => {
    s.script({ status: [SIGNED_IN] });
    const run = runNode(GATEWAY, ['status'], { env: s.env });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('calls: 3');
    expect(run.stdout).toContain('200000');
    expect(run.stdout).toContain('128000');
  });
});

describeUnix('acceptance: an Anthropic streaming request through the provider proxy', () => {
  it('reaches the gateway and the adapter and comes back as Anthropic events', async () => {
    const s = setup();
    const gw = await startGateway({ dir: gatewayDir(s.env), port: 0, env: s.env, python: s.env.OMC_COPILOT_PYTHON });
    const proxyDir = join(s.t.dir, 'proxy');
    s.script({
      login: [{ login: { url: 'https://github.com/login/device', code: 'ABCD-1234' } }, SIGNED_IN],
      call: [
        { delta: 'Hel' },
        { delta: 'lo' },
        { result: { text: 'Hello', tool_calls: [], usage: { input_tokens: 3, output_tokens: 2 }, finish: 'stop' } },
      ],
    });
    try {
      const login = runNode(GATEWAY, ['login', '--allow-plaintext', '--port', String(gw.port), '--opus', 'gpt-x'], { env: s.env });
      expect(login.status).toBe(0);
      const started = runNode(PROXY, ['start', '--profile', 'copilot', '--state-dir', proxyDir, '--port', '0'], { env: s.env, timeoutMs: 60000 });
      expect(started.status).toBe(0);
      const port = Number(/port=(\d+)/.exec(started.stdout)?.[1]);
      expect(port).toBeGreaterThan(0);
      const clientToken = readFileSync(join(proxyDir, 'client-token'), 'utf8').trim();
      const res = await new Promise((resolve, reject) => {
        const payload = JSON.stringify({ model: 'gpt-x', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'ping' }] });
        const req = http.request({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/v1/messages',
          headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${clientToken}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        }, (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(payload);
      });
      expect(res.status).toBe(200);
      expect(res.text).toContain('event: message_start');
      expect(res.text).toContain('event: message_stop');
      const text = res.text
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)))
        .filter((event) => event.delta?.type === 'text_delta')
        .map((event) => event.delta.text)
        .join('');
      expect(text).toBe('Hello');
      expect(res.text).not.toContain(gw.token);
    } finally {
      runNode(PROXY, ['stop', '--state-dir', proxyDir], { env: s.env });
      await gw.close();
      s.t.cleanup();
    }
  }, 90000);
});
