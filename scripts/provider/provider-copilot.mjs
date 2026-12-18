#!/usr/bin/env node
/* global process, Buffer, URL, setTimeout, clearTimeout */
// Copilot provider gateway. A loopback server that speaks OpenAI Chat Completions, so that a provider profile with
// wireApi "chat-completions" can be served by provider-proxy.mjs (which translates Claude Code's Anthropic requests,
// scripts/provider/lib/wire.cjs). Each request runs one turn of the GitHub Copilot SDK through the adapter
// scripts/provider/copilot_bridge.py. The adapter is ported from src/freehand/copilot_bridge.py of FreeHand (MIT).
//
//   provider-copilot.mjs login [--allow-plaintext] [--port N] [--opus M] [--sonnet M] [--haiku M]
//   provider-copilot.mjs logout | status | models
//
// The whole gateway is off unless OMC_COPILOT_GATEWAY=1. OMC_COPILOT_PYTHON names the interpreter that has the SDK
// (default python3). The adapter gets the GitHub token variables and nothing else from the environment, so the
// BYOK and endpoint overrides of the SDK never reach it. OMC never reads or copies the OAuth token: the SDK keeps it.

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const require = createRequire(import.meta.url);
const { stateDirOf } = require('./lib/profile.cjs');

const SWITCH = 'OMC_COPILOT_GATEWAY';
const LOGIN_URL = 'https://github.com/login/device';
const BRIDGE = fileURLToPath(new URL('./copilot_bridge.py', import.meta.url));
const CALL_TIMEOUT_MS = 10 * 60 * 1000;
// Variables the adapter gets. Everything else is left out, which also removes the SDK's BYOK and endpoint overrides.
const ADAPTER_ENV = [
  'PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'LANG', 'LC_ALL',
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
  return join(stateDirOf({ name: 'copilot', stateDir: null }, env), 'gateway');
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
export function runAdapter({ env, dir, request, timeoutMs = CALL_TIMEOUT_MS, onDelta = () => {}, onLogin = () => {} }) {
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
      if (error) fail(error);
      else done(value);
    };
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

async function askYes(stdin, stdout, question) {
  const rl = createInterface({ input: stdin, output: stdout });
  const answer = await new Promise((resolve) => rl.question(question, resolve));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function commandLogin({ env, stdin, stdout, stderr, flags }) {
  const dir = gatewayDir(env);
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
  writeStatus(dir, { ...readStatus(dir), authenticated: answer.authenticated === true, login: answer.login ?? '' });
  if (answer.authenticated !== true) throw new GatewayError('the sign-in did not finish');
  stdout.write(`signed in as ${answer.login}\n`);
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

const COMMANDS = { login: commandLogin, logout: commandLogout, status: commandStatus, models: commandModels };

export async function main(argv, { env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  if (env[SWITCH] !== '1') {
    stderr.write(`provider-copilot: the Copilot gateway is off; set ${SWITCH}=1 to use it\n`);
    return EXIT.CONFIG;
  }
  const [command, ...rest] = argv;
  if (!Object.hasOwn(COMMANDS, command)) {
    stderr.write('usage: provider-copilot.mjs login|logout|status|models [--allow-plaintext] [--port N] [--opus M] [--sonnet M] [--haiku M]\n');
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
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
