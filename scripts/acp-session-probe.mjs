/* global process, console, Buffer, setTimeout, clearTimeout */
/**
 * Owner probe for the ACP agent: starts `omc acp agent` (or the command given after --), then runs
 * initialize, session/new, session/list and session/close against the real SDK. It needs a logged-in
 * Claude Code and is run by the owner, never by CI. It sends no prompt, so no model call is made.
 *
 * Usage: node scripts/acp-session-probe.mjs [--cwd <absolute dir>] [-- <command> [args...]]
 */
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const argv = process.argv.slice(2);
const split = argv.indexOf('--');
const own = split === -1 ? argv : argv.slice(0, split);
const command = split === -1 ? ['omc', 'acp', 'agent'] : argv.slice(split + 1);
const cwdIndex = own.indexOf('--cwd');
const cwd = resolve(cwdIndex === -1 ? process.cwd() : own[cwdIndex + 1]);

const [program, ...args] = command;
const child = spawn(program, args, {
  env: { ...process.env, OMC_ACP_AGENT: '1' },
  stdio: ['pipe', 'pipe', 'inherit'],
});
child.on('error', (error) => {
  console.error(`cannot start ${program}: ${error.message}`);
  process.exit(1);
});

let buffer = '';
const waiting = new Map();
child.stdout.on('data', (chunk) => {
  buffer += Buffer.from(chunk).toString('utf8');
  for (let newline = buffer.indexOf('\n'); newline !== -1; newline = buffer.indexOf('\n')) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim() === '') continue;
    const message = JSON.parse(line);
    if (message.id !== undefined && waiting.has(message.id)) {
      waiting.get(message.id)(message);
      waiting.delete(message.id);
    } else if (message.method === 'session/update') {
      console.log(`update: ${JSON.stringify(message.params.update.sessionUpdate)}`);
    }
  }
});

let nextId = 1;
function request(method, params) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return new Promise((resolveRequest, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method}: no answer within 60 s`)), 60_000);
    waiting.set(id, (message) => {
      clearTimeout(timer);
      resolveRequest(message);
    });
  });
}

function show(method, message) {
  console.log(`${method}: ${JSON.stringify(message.error ?? message.result)}`);
  return message;
}

try {
  const init = show('initialize', await request('initialize', { protocolVersion: 1, clientCapabilities: {} }));
  console.log(`sessionCapabilities: ${JSON.stringify(init.result?.agentCapabilities?.sessionCapabilities ?? null)}`);
  const created = show('session/new', await request('session/new', { cwd, mcpServers: [] }));
  const sessionId = created.result?.sessionId;
  show('session/list', await request('session/list', { cwd }));
  if (sessionId !== undefined) show('session/close', await request('session/close', { sessionId }));
} finally {
  child.stdin.end();
  child.kill();
}
