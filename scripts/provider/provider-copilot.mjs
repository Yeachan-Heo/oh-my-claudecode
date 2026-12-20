#!/usr/bin/env node
/* global process, Buffer, URL, setTimeout, clearTimeout */
// Copilot provider gateway. A loopback server that speaks OpenAI Chat Completions, so that a provider profile with
// wireApi "chat-completions" can be served by provider-proxy.mjs (which translates Claude Code's Anthropic requests,
// scripts/provider/lib/wire.cjs). Each request runs one turn of the GitHub Copilot SDK through the adapter
// scripts/provider/copilot/adapter.py. The adapter is ported from src/freehand/copilot_bridge.py of FreeHand (MIT).
//
//   provider-copilot.mjs login [--allow-plaintext] [--port N] [--opus M] [--sonnet M] [--haiku M]
//   provider-copilot.mjs logout | status | models | start | stop
//
// The whole gateway is off unless OMC_COPILOT_GATEWAY=1. OMC_COPILOT_PYTHON names the interpreter that has the SDK
// (default python3). The adapter gets the GitHub token variables and nothing else from the environment, so the
// BYOK and endpoint overrides of the SDK never reach it. OMC never reads or copies the OAuth token: the SDK keeps it.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const require = createRequire(import.meta.url);
const { loadProfile, profilesFilePath, stateDirOf } = require('./lib/profile.cjs');
const { writeProfile } = require('./provider-import.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

const SWITCH = 'OMC_COPILOT_GATEWAY';
const LOGIN_URL = 'https://github.com/login/device';
const SELF = fileURLToPath(import.meta.url);
const PROXY = fileURLToPath(new URL('./provider-proxy.mjs', import.meta.url));
const BRIDGE = fileURLToPath(new URL('./copilot/adapter.py', import.meta.url));
const PROFILE_NAME = 'copilot';
export const DEFAULT_PORT = 33178;
const START_WAIT_MS = 10 * 1000;
const CALL_TIMEOUT_MS = 10 * 60 * 1000;
const UNAUTHORIZED_TEXT = 'the client token is missing or wrong';
// Variables the adapter gets. Everything else is left out, which also removes the SDK's BYOK and endpoint overrides.
// The proxy and CA variables stay in, so that a corporate network can still reach GitHub.
const ADAPTER_ENV = [
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'LANG', 'LC_ALL',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE',
  'GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN',
];
const EXIT = Object.freeze({ OK: 0, FAILURE: 1, CONFIG: 2 });
const FLAG_VALUES = { '--port': 'port', '--opus': 'opus', '--sonnet': 'sonnet', '--haiku': 'haiku' };

export class GatewayError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
  }
}

class UsageError extends Error {}

// Gateway state: the SDK's own state, the client token and the status file. It lives beside the provider state.
export function gatewayDir(env = process.env) {
  return join(stateDirOf({ name: PROFILE_NAME, stateDir: null }, env), 'gateway');
}

function statusPath(dir) {
  return join(dir, 'copilot-status.json');
}

export function readStatus(dir) {
  try {
    return JSON.parse(readFileSync(statusPath(dir), 'utf8'));
  } catch {
    return { authenticated: false, login: '', calls: 0, models: {} };
  }
}

export function writeStatus(dir, status) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = statusPath(dir);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

// Counts one answered call and keeps the window the adapter measured for its model (the last measurement wins).
function recordCall(dir, answer, model) {
  const status = readStatus(dir);
  const models = { ...(status.models ?? {}) };
  if (Number.isInteger(answer.context_window) && answer.context_window > 0) models[model] = { tokenLimit: answer.context_window };
  writeStatus(dir, { ...status, calls: (Number(status.calls) || 0) + 1, models });
}

// One line per profile model whose contextWindow is larger than the window measured for that model.
function contextWarnings(env, status) {
  let profile;
  try {
    profile = loadProfile(env, { name: PROFILE_NAME, onWarning: () => {} }).profile;
  } catch {
    return [];
  }
  const warnings = [];
  const seen = new Set();
  for (const tier of ['opus', 'sonnet', 'haiku']) {
    const id = profile.models?.[tier]?.id;
    const measured = id ? status.models?.[id]?.tokenLimit : undefined;
    if (!measured || seen.has(id) || profile.contextWindow <= measured) continue;
    seen.add(id);
    warnings.push(`profile ${PROFILE_NAME} sets contextWindow ${profile.contextWindow}, but Copilot reports ${measured} tokens for ${id}; set contextWindow to ${measured} or less`);
  }
  return warnings;
}

function adapterEnv(env, dir) {
  const out = { OMC_COPILOT_SDK_DIR: join(dir, 'copilot-sdk') };
  for (const name of ADAPTER_ENV) {
    if (env[name] !== undefined) out[name] = env[name];
  }
  return out;
}

// Runs the adapter once: the request goes in as one line, then stdin closes. Progress lines reach onDelta and onLogin;
// the answer is the result object, or a GatewayError with the adapter's fixed text. The adapter's stderr is dropped,
// because SDK tracebacks may carry tokens.
export function runAdapter({ env, dir, request, timeoutMs = CALL_TIMEOUT_MS, onDelta = () => {}, onLogin = () => {}, signal }) {
  const python = env.OMC_COPILOT_PYTHON || 'python3';
  return new Promise((done, fail) => {
    const child = spawn(python, [BRIDGE], { env: adapterEnv(env, dir), stdio: ['pipe', 'pipe', 'ignore'] });
    let answer = null;
    let buffer = '';
    let settled = false;
    const timer = timeoutMs > 0 ? setTimeout(() => child.kill('SIGKILL'), timeoutMs) : null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) fail(error);
      else done(value);
    };
    // A client that went away ends its turn here, so no answer is read and no premium request is spent on a reply nobody reads.
    const onAbort = () => {
      child.kill('SIGKILL');
      finish(new GatewayError('the client went away before the answer', 499));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const handle = (line) => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof message.delta === 'string') onDelta(message.delta);
      else if (message.login !== undefined) onLogin(message.login);
      else if (message.result !== undefined) answer = { result: message.result };
      else if (message.error !== undefined) answer = { error: String(message.error), status: Number(message.status) || 502 };
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let cut = buffer.indexOf('\n');
      while (cut >= 0) {
        const line = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 1);
        try {
          handle(line);
        } catch (error) {
          finish(error);
          child.kill('SIGKILL');
          return;
        }
        cut = buffer.indexOf('\n');
      }
    });
    child.on('error', () => finish(new GatewayError(`the Copilot adapter could not start; check OMC_COPILOT_PYTHON (${python})`, 500)));
    child.on('close', (code) => {
      try {
        handle(buffer);
      } catch (error) {
        finish(error);
        return;
      }
      if (answer && answer.error !== undefined) finish(new GatewayError(answer.error, answer.status));
      else if (answer) finish(null, answer.result);
      else finish(new GatewayError(`the Copilot adapter ended without an answer (exit ${code})`, 502));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}

function parseFlags(argv) {
  const flags = { allowPlaintext: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--allow-plaintext') {
      flags.allowPlaintext = true;
    } else if (Object.hasOwn(FLAG_VALUES, arg)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      flags[FLAG_VALUES[arg]] = value;
    } else {
      throw new UsageError(`unknown option ${arg}`);
    }
  }
  return flags;
}

function portOf(flags, fallback = DEFAULT_PORT) {
  const port = flags.port === undefined ? fallback : Number(flags.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError('--port needs a number from 1 to 65535');
  return port;
}

// The copilot profile as the profiles file has it now, or null when there is none yet.
function currentCopilotProfile(env) {
  try {
    return loadProfile(env, { name: PROFILE_NAME, onWarning: () => {} }).profile;
  } catch {
    return null;
  }
}

// The port that the copilot profile already names, so that a command without --port keeps it.
function savedPortOf(profile) {
  if (!profile) return undefined;
  try {
    return Number(new URL(profile.baseUrl).port) || undefined;
  } catch {
    return undefined;
  }
}

// Tiers that the command line does not name keep the model ids of the profile they replace.
function tiersOf(flags, previous) {
  const kept = (tier) => previous?.models?.[tier]?.id ?? 'auto';
  return { opus: flags.opus ?? kept('opus'), sonnet: flags.sonnet ?? kept('sonnet'), haiku: flags.haiku ?? kept('haiku') };
}

// The copilot profile: the gateway address, the client token file, and every tier on the Chat Completions wire.
// A contextWindow that the profile sets by hand is kept, because the profile is replaced as a whole.
async function writeCopilotProfile(env, dir, port, tiers, previous) {
  ensureClientToken(dir);
  const tier = (id) => ({ id, wireApi: 'chat-completions' });
  const plan = {
    name: PROFILE_NAME,
    target: 'providers',
    file: profilesFilePath(env),
    entry: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: { file: join(dir, 'client-token') },
      models: { opus: tier(tiers.opus), sonnet: tier(tiers.sonnet), haiku: tier(tiers.haiku) },
      ...(previous?.contextWindowExplicit ? { contextWindow: previous.contextWindow } : {}),
    },
  };
  try {
    await writeProfile(plan, env, { replace: true });
  } catch (error) {
    throw new GatewayError(error.message);
  }
}

async function askYes(stdin, stdout, question) {
  const rl = createInterface({ input: stdin, output: stdout });
  const answer = await new Promise((resolve) => rl.question(question, resolve));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function commandLogin({ env, stdin, stdout, stderr, flags }) {
  const dir = gatewayDir(env);
  const previous = currentCopilotProfile(env);
  const port = portOf(flags, savedPortOf(previous));
  const tiers = tiersOf(flags, previous);
  let allow = flags.allowPlaintext;
  if (!allow) {
    if (!stdin.isTTY) {
      stderr.write('provider-copilot: login without a terminal needs --allow-plaintext, because the sign-in is kept in a file\n');
      return EXIT.CONFIG;
    }
    allow = await askYes(stdin, stdout, `Keep the GitHub sign-in in a file under ${join(dir, 'copilot-sdk')}? [y/N] `);
  }
  const answer = await runAdapter({
    env,
    dir,
    timeoutMs: 0,
    request: { operation: 'login', allow_plaintext: allow },
    onLogin: (login) => {
      if (login.url !== LOGIN_URL) throw new GatewayError('Copilot returned an unexpected GitHub verification address.');
      stdout.write(`Open ${login.url} and enter the code ${login.code}\n`);
    },
  });
  if (answer.authenticated !== true) throw new GatewayError('the sign-in did not finish');
  writeStatus(dir, { ...readStatus(dir), authenticated: true, login: answer.login ?? '' });
  await writeCopilotProfile(env, dir, port, tiers, previous);
  stdout.write(`signed in as ${answer.login}; profile ${PROFILE_NAME} points at 127.0.0.1:${port}\n`);
  return EXIT.OK;
}

async function commandStatus({ env, stdout }) {
  const dir = gatewayDir(env);
  const answer = await runAdapter({ env, dir, request: { operation: 'status' } });
  writeStatus(dir, { ...readStatus(dir), authenticated: answer.authenticated === true, login: answer.login ?? '' });
  if (answer.authenticated !== true) {
    stdout.write('not signed in; run login\n');
    return EXIT.FAILURE;
  }
  stdout.write(`${answer.login}\n`);
  const status = readStatus(dir);
  stdout.write(`calls: ${status.calls ?? 0}\n`);
  for (const warning of contextWarnings(env, status)) stdout.write(`warning: ${warning}\n`);
  return EXIT.OK;
}

async function commandLogout({ env, stdout }) {
  const dir = gatewayDir(env);
  await runAdapter({ env, dir, request: { operation: 'logout' } });
  writeStatus(dir, { ...readStatus(dir), authenticated: false, login: '' });
  stdout.write('signed out\n');
  return EXIT.OK;
}

async function commandModels({ env, stdout }) {
  const answer = await runAdapter({ env, dir: gatewayDir(env), request: { operation: 'models' } });
  for (const model of answer.models ?? []) stdout.write(`${model.slug}\n`);
  return EXIT.OK;
}

// --- gateway ----------------------------------------------------------------------------------------------------

const MAX_BODY_BYTES = 8 * 1024 * 1024;

// The client token that provider-proxy.mjs sends to this gateway (its apiKey file). Made once, mode 0600.
export function ensureClientToken(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'client-token');
  if (!existsSync(file)) writeFileSync(file, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  return readFileSync(file, 'utf8').trim();
}

const errorBody = (message, type = 'invalid_request_error') => ({ error: { message, type } });

function sendJson(res, status, body) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function sameToken(given, expected) {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

// Aborted when the client closes the response, so that a turn nobody reads is stopped.
function clientSignal(res) {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  return controller.signal;
}

function readBody(req) {
  return new Promise((done, fail) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(new GatewayError('request body too large', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
    req.on('error', fail);
  });
}

function parseRequest(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new GatewayError('request body is not JSON', 400);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new GatewayError('request body must be an object', 400);
  if (typeof body.model !== 'string' || body.model.trim() === '') throw new GatewayError('model must be a non-empty string', 400);
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw new GatewayError('messages must be a non-empty array', 400);
  return body;
}

// Function tools as the adapter takes them: a name, a description and a JSON schema. The adapter attaches no handler.
function declarationsOf(tools) {
  if (tools === undefined) return [];
  if (!Array.isArray(tools)) throw new GatewayError('tools must be an array', 400);
  return tools
    .filter((tool) => tool && tool.type === 'function' && tool.function && typeof tool.function.name === 'string')
    .map((tool) => ({
      name: tool.function.name,
      description: typeof tool.function.description === 'string' ? tool.function.description : '',
      parameters: tool.function.parameters ?? { type: 'object', properties: {} },
    }));
}

function finishOf(answer) {
  if (answer.tool_calls?.length) return 'tool_calls';
  if (answer.finish === 'length') return 'length';
  if (answer.finish === 'content_filter') return 'content_filter';
  return 'stop';
}

function usageOf(usage) {
  const prompt = Number(usage?.input_tokens) || 0;
  const completion = Number(usage?.output_tokens) || 0;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

function toolCallsOf(calls, indexed) {
  return calls.map((call, index) => ({
    ...(indexed ? { index } : {}),
    id: String(call.id),
    type: 'function',
    function: { name: String(call.name), arguments: JSON.stringify(call.arguments ?? {}) },
  }));
}

// Loopback gateway on 127.0.0.1. `dir` holds the client token and the status file; `python` overrides OMC_COPILOT_PYTHON.
// Requests are checked in this order: Host header (DNS rebinding), client token, route. Each one is one adapter run.
export function startGateway({ dir, port = 0, env = process.env, python }) {
  const adapterEnvironment = python ? { ...env, OMC_COPILOT_PYTHON: python } : env;
  const token = ensureClientToken(dir);

  async function listModels(res) {
    const answer = await runAdapter({ env: adapterEnvironment, dir, request: { operation: 'models' } });
    const measured = readStatus(dir).models ?? {};
    sendJson(res, 200, {
      object: 'list',
      data: (answer.models ?? []).map((model) => ({
        id: model.slug,
        object: 'model',
        created: 0,
        owned_by: 'github-copilot',
        ...(measured[model.slug] ? { context_window: measured[model.slug].tokenLimit } : {}),
      })),
    });
  }

  async function chatCompletion(req, res) {
    const body = parseRequest(await readBody(req));
    const request = { operation: 'call', model: body.model, items: body.messages, tools: declarationsOf(body.tools) };
    const meta = { id: `chatcmpl-${randomBytes(12).toString('hex')}`, created: Math.floor(Date.now() / 1000), model: body.model };
    const signal = clientSignal(res);
    if (body.stream === true) return streamTurn(res, request, meta, signal);
    const answer = await runAdapter({ env: adapterEnvironment, dir, request, signal });
    recordCall(dir, answer, meta.model);
    sendJson(res, 200, {
      id: meta.id,
      object: 'chat.completion',
      created: meta.created,
      model: meta.model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: answer.text ?? '',
          ...(answer.tool_calls?.length ? { tool_calls: toolCallsOf(answer.tool_calls, false) } : {}),
        },
        finish_reason: finishOf(answer),
      }],
      usage: usageOf(answer.usage),
    });
  }

  // One turn as Chat Completions chunks: text deltas as the adapter prints them, then tool calls and usage, then [DONE].
  // The 200 status and the role chunk wait for the first output, so a refusal before any output keeps its HTTP status.
  async function streamTurn(res, request, meta, signal) {
    let started = false;
    const chunk = (delta, finish = null, extra = {}) => {
      res.write(`data: ${JSON.stringify({ id: meta.id, object: 'chat.completion.chunk', created: meta.created, model: meta.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
    };
    const start = () => {
      if (started) return;
      started = true;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      chunk({ role: 'assistant', content: '' });
    };
    const onDelta = (text) => {
      start();
      chunk({ content: text });
    };
    let answer;
    try {
      answer = await runAdapter({ env: adapterEnvironment, dir, request, signal, onDelta });
    } catch (error) {
      if (!started) throw error;
      // The 200 status is already sent, so a failed turn ends the stream with an error event.
      if (signal.aborted) return;
      const message = error instanceof GatewayError ? error.message : 'the gateway failed';
      res.write(`data: ${JSON.stringify(errorBody(message, 'api_error'))}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    start();
    recordCall(dir, answer, meta.model);
    if (answer.tool_calls?.length) chunk({ tool_calls: toolCallsOf(answer.tool_calls, true) });
    chunk({}, finishOf(answer), { usage: usageOf(answer.usage) });
    res.end('data: [DONE]\n\n');
  }

  async function route(req, res) {
    const bound = server.address().port;
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${bound}` && host !== `localhost:${bound}`) {
      throw new GatewayError('the Host header must be the loopback address of this gateway', 403);
    }
    const authorization = String(req.headers.authorization ?? '');
    if (!authorization.startsWith('Bearer ') || !sameToken(authorization.slice(7).trim(), token)) {
      throw new GatewayError(UNAUTHORIZED_TEXT, 401);
    }
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/v1/models') return listModels(res);
    if (req.method === 'POST' && path === '/v1/chat/completions') return chatCompletion(req, res);
    throw new GatewayError('no such endpoint', 404);
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      if (error instanceof GatewayError) sendJson(res, error.status, errorBody(error.message, error.status < 500 ? 'invalid_request_error' : 'api_error'));
      else sendJson(res, 500, errorBody('internal gateway error', 'api_error'));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        token,
        close: () => new Promise((done) => {
          server.closeAllConnections();
          server.close(() => done());
        }),
      });
    });
  });
}

function gatewayListening(port) {
  return new Promise((done) => {
    // Without a token the gateway answers 401 with its own text and runs no adapter. Another HTTP service on the port is not this gateway.
    const req = http.get({ host: '127.0.0.1', port, path: '/v1/models', headers: { host: `127.0.0.1:${port}` }, timeout: 1000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => done(res.statusCode === 401 && text.includes(UNAUTHORIZED_TEXT)));
      res.on('error', () => done(false));
    });
    req.on('error', () => done(false));
    req.on('timeout', () => {
      req.destroy();
      done(false);
    });
  });
}

async function waitUntil(check, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

// Runs the gateway in the background unless it already listens, then starts the provider proxy on the copilot profile.
async function commandStart({ env, stdout, stderr, flags }) {
  const port = portOf(flags, savedPortOf(currentCopilotProfile(env)));
  if (await gatewayListening(port)) {
    stdout.write(`gateway already running on 127.0.0.1:${port}\n`);
  } else {
    const child = spawn(process.execPath, [SELF, 'serve', '--port', String(port)], { detached: true, stdio: 'ignore', env });
    child.unref();
    if (!(await waitUntil(() => gatewayListening(port), START_WAIT_MS))) {
      throw new GatewayError(`the gateway did not start on 127.0.0.1:${port}; see ${join(gatewayDir(env), 'gateway.log')}`, 500);
    }
    stdout.write(`gateway started on 127.0.0.1:${port}\n`);
  }
  const proxy = spawnSync(process.execPath, [PROXY, 'start', '--profile', PROFILE_NAME], { env, stdio: 'inherit' });
  if (proxy.status !== 0) {
    stderr.write('provider-copilot: provider-proxy did not start on the copilot profile\n');
    return EXIT.FAILURE;
  }
  return EXIT.OK;
}

// The gateway in the foreground, until SIGTERM or SIGINT. `start` runs it this way in the background. Its pid goes to
// gateway.pid for `stop`. Its start error goes to gateway.log, because the background process has no terminal.
async function commandServe({ env, flags }) {
  const dir = gatewayDir(env);
  const port = portOf(flags);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let gateway;
  try {
    gateway = await startGateway({ dir, port, env });
  } catch (error) {
    appendFileSync(join(dir, 'gateway.log'), `${new Date().toISOString()} the gateway did not start on 127.0.0.1:${port}: ${error.message}\n`, { mode: 0o600 });
    return EXIT.FAILURE;
  }
  const pidFile = join(dir, 'gateway.pid');
  writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
  await new Promise((done) => {
    process.once('SIGTERM', done);
    process.once('SIGINT', done);
  });
  await gateway.close();
  rmSync(pidFile, { force: true });
  return EXIT.OK;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Stops the background gateway that serve recorded in gateway.pid. A stale pid file is removed.
async function commandStop({ env, stdout }) {
  const pidFile = join(gatewayDir(env), 'gateway.pid');
  const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
  rmSync(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid < 1 || !processAlive(pid)) {
    stdout.write('gateway is not running\n');
    return EXIT.OK;
  }
  process.kill(pid, 'SIGTERM');
  stdout.write(`gateway stopped (pid ${pid})\n`);
  return EXIT.OK;
}

const COMMANDS = {
  login: commandLogin,
  logout: commandLogout,
  status: commandStatus,
  models: commandModels,
  start: commandStart,
  stop: commandStop,
  serve: commandServe,
};

export async function main(argv, { env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  if (env[SWITCH] !== '1') {
    stderr.write(`provider-copilot: the Copilot gateway is off; set ${SWITCH}=1 to use it\n`);
    return EXIT.CONFIG;
  }
  const [command, ...rest] = argv;
  if (!Object.hasOwn(COMMANDS, command)) {
    stderr.write('usage: provider-copilot.mjs login|logout|status|models|start|stop [--allow-plaintext] [--port N] [--opus M] [--sonnet M] [--haiku M]\n');
    return EXIT.CONFIG;
  }
  try {
    return await COMMANDS[command]({ env, stdin, stdout, stderr, flags: parseFlags(rest) });
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`provider-copilot: ${error.message}\n`);
      return EXIT.CONFIG;
    }
    if (error instanceof GatewayError) {
      stderr.write(`provider-copilot: ${error.message}\n`);
      return EXIT.FAILURE;
    }
    throw error;
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(SELF);
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
