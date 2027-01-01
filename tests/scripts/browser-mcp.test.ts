/**
 * Controlled browser launcher: scripts/browser-mcp.mjs and its lib modules.
 *
 * chrome, npx and claude are fake scripts on a temporary PATH. HOME and
 * OMC_STATE_DIR point into the same temporary sandbox, so the real ~/.omc and
 * ~/.claude are never read or written. The live test runs only when CHROME_PATH
 * names a real Chrome or Chromium binary.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { connect as connectNet, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  browserDataDir,
  buildMcpArgs,
  buildPlaywrightArgs,
  CHROME_DEVTOOLS_MCP_VERSION,
  FIREFOX_MCP_VERSION,
  findFreePort,
  findPlaywrightFirefox,
  loadBrowserProfiles,
  parseCdpUrl,
  PLAYWRIGHT_MCP_VERSION,
  redactUrl,
  resolveNpx,
} from '../../scripts/lib/browser-profiles.mjs';
import {
  acquireBrowser,
  clearStaleLock,
  ownsPid,
  releaseBrowser,
  resolveAttachEndpoint,
  startTimeOf,
} from '../../scripts/lib/browser-session.mjs';
import { startDialogGuard } from '../../scripts/lib/browser-dialog-guard.mjs';
import { relayStdio } from '../../scripts/lib/browser-relay.mjs';
import { EventEmitter } from 'node:events';
import { popupsOf } from '../../scripts/lib/browser-window.mjs';
import { isSnapFirefox } from '../../scripts/lib/browser-detect.mjs';
import { claudeInvocation, main as launcherMain, nodeProblem } from '../../scripts/browser-mcp.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO, 'scripts', 'browser-mcp.mjs');
const NODE_SHEBANG = `#!${process.execPath}\n`;
// The fake Chrome serves its DevTools WebSocket with this package, which a sandbox has no node_modules for.
const WS_MODULE = join(REPO, 'node_modules', 'ws');
// The launcher refuses Node.js below 22 (no npm package, global WebSocket). Tests on older runners check the refusal instead.
const NODE_22_OR_NEWER = Number.parseInt(process.versions.node, 10) >= 22;
// On Node 20 vitest workers get the global WebSocket through --experimental-websocket; a child process needs the same flag.
const WEBSOCKET_EXEC_ARGS = !NODE_22_OR_NEWER && typeof globalThis.WebSocket === 'function' ? ['--experimental-websocket'] : [];

interface Sandbox {
  root: string;
  home: string;
  bin: string;
  state: string;
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, NODE_SHEBANG + body);
  chmodSync(path, 0o755);
}

function makeSandbox(options: { chrome: boolean }): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'omc-browser-test-'));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const state = join(root, 'state');
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, 'claude'), { recursive: true });

  if (options.chrome) {
    // Fake Chrome: records its argv and start count, serves /json/version on the requested port.
    writeExecutable(join(bin, 'chrome'), `
const fs = require('fs');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require(${JSON.stringify(WS_MODULE)});
const argv = process.argv.slice(2);
const root = process.env.FAKE_ROOT;
const port = Number(argv.find((a) => a.startsWith('--remote-debugging-port=')).split('=')[1]);
fs.appendFileSync(path.join(root, 'chrome-starts.log'), JSON.stringify(argv) + '\\n');
fs.writeFileSync(path.join(root, 'chrome-argv.json'), JSON.stringify(argv));
fs.writeFileSync(path.join(root, 'chrome-pid.txt'), String(process.pid));
// FAKE_CHROME_MODE=sigkill: the process dies by signal during start, as a crashing Chrome does.
if (process.env.FAKE_CHROME_MODE === 'sigkill') process.kill(process.pid, 'SIGKILL');
// VICTIM_PID: record whether that process is still alive (not a zombie) when this Chrome starts.
if (process.env.VICTIM_PID) {
  let alive = true;
  try {
    const stat = fs.readFileSync('/proc/' + process.env.VICTIM_PID + '/stat', 'utf8');
    alive = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    alive = false;
  }
  fs.writeFileSync(path.join(root, 'victim-alive-at-start.txt'), alive ? 'alive' : 'dead');
}
const server = http.createServer((req, res) => {
  if (req.url === '/json/version') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fake' }));
  } else if (req.url === '/fake-popup') {
    // FAKE_CLICK_POPUP: the page of a click opens a popup. Every DevTools client hears of it before this answer.
    for (const client of wss.clients) client.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'S2', targetInfo: { targetId: 'P1', type: 'page', url: 'https://popup.test/', openerId: 'T1' } } }));
    res.end();
  } else {
    res.statusCode = 404;
    res.end();
  }
});
// DevTools WebSocket: on Target.setAutoAttach it answers, attaches one page and raises a dialog on it; a reply to that
// dialog is logged, so a test can see what the dialog guard answered.
const wss = new WebSocketServer({ server });
wss.on('connection', (socket) => {
  socket.on('message', (data) => {
    const message = JSON.parse(String(data));
    if (message.method === 'Target.setAutoAttach') {
      if (process.env.FAKE_CHROME_STALL_ATTACH === '1') {
        fs.writeFileSync(path.join(root, 'attach-attempted'), '1');
        return;
      }
      socket.send(JSON.stringify({ id: message.id, result: {} }));
      socket.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { type: 'page' } } }));
      socket.send(JSON.stringify({ method: 'Page.javascriptDialogOpening', params: { type: 'confirm', message: 'x' }, sessionId: 'S1' }));
    } else if (message.method === 'Target.createTarget' || message.method === 'Target.closeTarget') {
      // FAKE_CHROME_WINDOW_FAIL=create or =close: that command is refused, as a Chrome that cannot open or close a window refuses it.
      fs.appendFileSync(path.join(root, 'windows.log'), JSON.stringify(message) + '\\n');
      const refused = process.env.FAKE_CHROME_WINDOW_FAIL === (message.method === 'Target.createTarget' ? 'create' : 'close');
      if (refused) socket.send(JSON.stringify({ id: message.id, error: { code: -32000, message: 'window refused' } }));
      else socket.send(JSON.stringify({ id: message.id, result: message.method === 'Target.createTarget' ? { targetId: 'W1' } : {} }));
    } else if (message.method === 'Runtime.evaluate') {
      // window.open of a new page: its fragment tag is logged, and Target.getTargets then lists that page.
      const match = /#omc-([0-9a-f]+)/.exec(String(message.params.expression));
      if (match) fs.appendFileSync(path.join(root, 'tabs.log'), match[1] + '\\n');
      socket.send(JSON.stringify({ id: message.id, result: { result: { type: 'object' } } }));
    } else if (message.method === 'Target.getTargets') {
      // The window of the session, a page of another session that must never be closed, and the pages opened by window.open.
      const tags = fs.existsSync(path.join(root, 'tabs.log')) ? fs.readFileSync(path.join(root, 'tabs.log'), 'utf8').split('\\n').filter((tag) => tag !== '') : [];
      const targetInfos = [{ targetId: 'W1', type: 'page', url: 'about:blank' }, { targetId: 'OTHER', type: 'page', url: 'https://other.test/' }];
      tags.forEach((tag, index) => targetInfos.push({ targetId: 'T' + (index + 1), type: 'page', url: 'about:blank#omc-' + tag }));
      // FAKE_CHROME_POPUP=1: a popup of the session's first page, and a popup of the other session's page (which is not closed).
      if (process.env.FAKE_CHROME_POPUP === '1' && tags.length > 0) {
        targetInfos.push({ targetId: 'P1', type: 'page', url: 'https://popup.test/', openerId: 'T1' });
        targetInfos.push({ targetId: 'U1', type: 'page', url: 'https://user.test/', openerId: 'OTHER' });
      }
      socket.send(JSON.stringify({ id: message.id, result: { targetInfos } }));
    } else if (message.method === 'Page.handleJavaScriptDialog') {
      fs.appendFileSync(path.join(root, 'dialog-replies.log'), JSON.stringify(message) + '\\n');
    }
  });
});
// FAKE_CHROME_BIND_DELAY_MS: bind the port later, as a slow Chrome does, so another start can see it still free.
const bindDelay = Number(process.env.FAKE_CHROME_BIND_DELAY_MS ?? 0);
if (bindDelay > 0) setTimeout(() => server.listen(port, '127.0.0.1'), bindDelay);
else server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`);
  }

  // Fake Firefox, first on PATH: a native Firefox profile finds this one, not a Firefox installed on the machine.
  writeExecutable(join(bin, 'firefox'), '');

  // Fake npx: records its argv under FAKE_NPX_ID; exits at once, or when FAKE_NPX_RELEASE appears.
  writeExecutable(join(bin, 'npx'), `
const fs = require('fs');
const path = require('path');
const mode = process.env.FAKE_MCP_MODE;
// The pages of mode relay: the first is another session's page, then one per page window.open made (tabs.log of FAKE_ROOT).
function pagesText() {
  const lines = ['## Pages', '1: https://other.test [selected]'];
  const file = path.join(process.env.FAKE_ROOT, 'tabs.log');
  const tags = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\\n').filter((tag) => tag !== '') : [];
  tags.forEach((tag, index) => lines.push((index + 2) + ': about:blank#omc-' + tag));
  return lines.join('\\n');
}
if (mode) {
  fs.writeFileSync(path.join(process.env.FAKE_ROOT, 'mcp-argv.json'), JSON.stringify(process.argv.slice(2)));
  if (mode === 'exit') process.exit(1);
  // FAKE_MCP_IGNORE_TERM: the server does not stop on SIGTERM, so it ends only when its stdin ends.
  if (process.env.FAKE_MCP_IGNORE_TERM) process.on('SIGTERM', () => {});
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id === undefined) continue;
      if (message.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {
          protocolVersion: message.params && message.params.protocolVersion ? message.params.protocolVersion : '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-playwright', version: '1.0.0' },
        } }) + '\\n');
      } else if (message.method === 'tools/list') {
        if (mode === 'list_error') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'tools/list failed' } }) + '\\n');
        } else {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [
            { name: 'browser_navigate', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } },
            { name: 'browser_snapshot', inputSchema: { type: 'object' } },
          ] } }) + '\\n');
        }
      } else if (message.method === 'tools/call' && mode === 'relay') {
        const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
        const name = message.params.name;
        const args = message.params.arguments || {};
        fs.appendFileSync(path.join(process.env.FAKE_ROOT, 'calls.log'), JSON.stringify(message.params) + '\\n');
        if (name === 'list_pages') {
          const answer = () => {
            if (process.env.FAKE_LIST_ERROR) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'list failed' } }) + '\\n');
            else reply({ content: [{ type: 'text', text: pagesText() }] });
          };
          const delay = Number(process.env.FAKE_LIST_DELAY_MS || 0);
          if (delay > 0) setTimeout(answer, delay);
          else answer();
        } else if (name === 'navigate_page') {
          reply({ content: [{ type: 'text', text: 'navigated page ' + args.pageId + ' to ' + args.url }] });
        } else if (name === 'click' && process.env.FAKE_CLICK_POPUP) {
          // FAKE_CLICK_POPUP: the click opens a popup of its page, which the fake Chrome reports before it answers the request here.
          const argv = JSON.parse(fs.readFileSync(path.join(process.env.FAKE_ROOT, 'chrome-argv.json'), 'utf8'));
          const port = argv.find((arg) => arg.startsWith('--remote-debugging-port=')).split('=')[1];
          fetch('http://127.0.0.1:' + port + '/fake-popup').then(() => reply({ content: [{ type: 'text', text: name + ' ok' }] }));
        } else {
          reply({ content: [{ type: 'text', text: name + ' ok' }] });
        }
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
} else {
  // The pid comes first: a test that sees the argv file can read the pid at once.
  fs.writeFileSync(path.join(process.env.FAKE_ROOT, 'npx-pid-' + process.env.FAKE_NPX_ID + '.txt'), String(process.pid));
  fs.writeFileSync(path.join(process.env.FAKE_ROOT, 'npx-' + process.env.FAKE_NPX_ID + '.json'), JSON.stringify(process.argv.slice(2)));
  fs.writeFileSync(path.join(process.env.FAKE_ROOT, 'npx-env-' + process.env.FAKE_NPX_ID + '.txt'), process.env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS || '');
  fs.writeFileSync(path.join(process.env.FAKE_ROOT, 'npx-gd-' + process.env.FAKE_NPX_ID + '.txt'), process.env.GECKODRIVER_CACHE_DIR || '');
  const release = process.env.FAKE_NPX_RELEASE;
  if (!release) process.exit(0);
  const timer = setInterval(() => { if (fs.existsSync(release)) process.exit(0); }, 50);
}
`);

  // Fake claude: records every call and keeps the user-scope servers in .claude.json of CLAUDE_CONFIG_DIR, as the real CLI
  // does. Like the real CLI, `mcp add` refuses a name that is already registered, and `mcp remove` refuses a name that is not.
  // FAKE_CLAUDE_FAIL_ADD: "first" refuses the first add, "all" refuses every add; a refused add stores nothing.
  writeExecutable(join(bin, 'claude'), `
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const root = process.env.FAKE_ROOT;
const calls = path.join(root, 'claude-calls.log');
fs.appendFileSync(calls, JSON.stringify(args) + '\\n');
const file = path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const servers = config.mcpServers ?? {};
if (args[0] === 'mcp' && args[1] === 'add') {
  const adds = fs.readFileSync(calls, 'utf8').split('\\n').filter((line) => line.includes('"mcp","add"')).length;
  const failing = process.env.FAKE_CLAUDE_FAIL_ADD;
  if (failing === 'all' || (failing === 'first' && adds === 1)) {
    console.error('fake claude: add refused');
    process.exit(1);
  }
  if (servers['omc-browser']) {
    console.error('MCP server omc-browser already exists in user config');
    process.exit(1);
  }
  const dash = args.indexOf('--');
  servers['omc-browser'] = { type: 'stdio', command: args[dash + 1], args: args.slice(dash + 2), env: {} };
} else if (args[0] === 'mcp' && args[1] === 'remove') {
  if (!servers['omc-browser']) {
    console.error('No MCP server found with name: omc-browser');
    process.exit(1);
  }
  delete servers['omc-browser'];
}
fs.writeFileSync(file, JSON.stringify({ ...config, mcpServers: servers }));
`);

  return { root, home, bin, state };
}

function sandboxEnv(sb: Sandbox, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: sb.bin,
    HOME: sb.home,
    FAKE_ROOT: sb.root,
    OMC_STATE_DIR: sb.state,
    CHROME_PATH: join(sb.bin, 'chrome'),
    // claude's own config (.claude.json) lives here: the fake claude and the launcher read the user-scope entry from it.
    CLAUDE_CONFIG_DIR: join(sb.root, 'claude'),
    // The user config lives under the sandbox home on every platform (XDG on POSIX, APPDATA on Windows).
    XDG_CONFIG_HOME: join(sb.home, '.config'),
    APPDATA: join(sb.home, '.config'),
  };
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}

function launcher(sb: Sandbox, args: string[], extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: sb.root,
    env: sandboxEnv(sb, extra),
    encoding: 'utf8',
    timeout: 60_000,
  });
}

// A `run` session that the test awaits, with its output. Used where the test process must keep serving HTTP meanwhile.
function runLauncher(sb: Sandbox, args: string[], extra: Record<string, string> = {}): Promise<{ status: number | null; output: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: sb.root, env: sandboxEnv(sb, extra), stdio: 'pipe' });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('exit', (status) => resolveRun({ status, output }));
  });
}

/** A DevTools /json/version endpoint on a free loopback port, as a browser started with its own debugging port serves it. */
function serveVersion(): Promise<{ server: Server; port: number }> {
  let port = 0;
  const server = createHttpServer((req, res) => {
    if (req.url === '/json/version') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/attach` }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  return new Promise((resolveServe) => {
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      resolveServe({ server, port });
    });
  });
}

// A long-lived `run` session. The sh wrapper gives every session its own parent pid, which is the lease key.
function startSession(sb: Sandbox, extra: Record<string, string>, cwd = sb.root) {
  const child = spawn('/bin/sh', ['-c', '"$0" "$@"; exit $?', process.execPath, SCRIPT, 'run'], {
    cwd,
    env: sandboxEnv(sb, extra),
    stdio: 'ignore',
  });
  const done = new Promise<number | null>((resolveDone) => child.on('exit', (code) => resolveDone(code)));
  return { child, done };
}

async function waitFor(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

// The value that follows a flag in an argv, or undefined when the flag is absent.
function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

function readLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line.length > 0);
}

// The user-scope entry of omc-browser in the sandbox's claude config, as the fake claude and the launcher see it.
function seedEntry(sb: Sandbox, entry: Record<string, unknown>): void {
  writeFileSync(join(sb.root, 'claude', '.claude.json'), JSON.stringify({ mcpServers: { 'omc-browser': entry } }));
}

function userEntry(sb: Sandbox): Record<string, unknown> | undefined {
  const file = join(sb.root, 'claude', '.claude.json');
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')).mcpServers?.['omc-browser'];
}

// Linux: a zombie still answers kill -0, so its state is read from /proc.
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    // No /proc outside Linux. On Linux the process was reaped after the check above.
    return process.platform !== 'linux';
  }
}

// Managed Chrome state lives beside the profile data, under the home directory, not under each repository.
function browserStateDir(sb: Sandbox): string {
  return join(sb.home, '.omc', 'browser', '.state');
}

function writeProjectConfig(sb: Sandbox, config: unknown): void {
  mkdirSync(join(sb.root, '.claude'), { recursive: true });
  writeFileSync(join(sb.root, '.claude', 'omc.jsonc'), JSON.stringify(config));
}

function writeUserConfig(sb: Sandbox, config: unknown): void {
  mkdirSync(join(sb.home, '.config', 'claude-omc'), { recursive: true });
  writeFileSync(join(sb.home, '.config', 'claude-omc', 'config.jsonc'), JSON.stringify(config));
}

function stateFile(sb: Sandbox, profile = 'omc'): { chromePid: number; webSocketDebuggerUrl: string } {
  const path = join(browserStateDir(sb), `${profile}.json`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function occupyPort(port: number): Promise<Server> {
  return new Promise((resolveOpen, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolveOpen(server as unknown as Server));
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

describe('buildPlaywrightArgs and port selection', () => {
  it('builds the pinned Playwright MCP argv with origins joined by semicolons', () => {
    expect(buildPlaywrightArgs({
      profile: { mode: 'managed', headless: true, allowedOrigins: ['https://a.com', 'https://b.com'] },
      wsEndpoint: 'ws://127.0.0.1:18801/devtools/browser/abc',
      pin: '0.0.0',
    })).toEqual([
      '-y',
      '@playwright/mcp@0.0.0',
      '--cdp-endpoint',
      'ws://127.0.0.1:18801/devtools/browser/abc',
      '--allowed-origins',
      'https://a.com;https://b.com',
    ]);
  });

  it('omits --allowed-origins when the profile lists none', () => {
    const args = buildPlaywrightArgs({
      profile: { mode: 'managed', headless: true, allowedOrigins: [] },
      wsEndpoint: 'ws://127.0.0.1:18801/devtools/browser/abc',
      pin: PLAYWRIGHT_MCP_VERSION,
    });
    expect(args).not.toContain('--allowed-origins');
    expect(args[1]).toBe(`@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`);
  });

  it('builds the Firefox argv: Playwright starts its own browser, with no DevTools endpoint', () => {
    const firefox = { browser: 'firefox', headless: true, allowedOrigins: ['https://a.com'] };
    expect(buildPlaywrightArgs({ profile: firefox, pin: '0.0.0' })).toEqual([
      '-y',
      '@playwright/mcp@0.0.0',
      '--browser',
      'firefox',
      '--isolated',
      '--headless',
      '--allowed-origins',
      'https://a.com',
    ]);
    expect(buildPlaywrightArgs({ profile: { ...firefox, headless: false }, pin: '0.0.0' })).not.toContain('--headless');
  });

  it('gives a Firefox profile its storageState without a second --isolated', () => {
    const args = buildPlaywrightArgs({
      profile: { browser: 'firefox', headless: true, allowedOrigins: [], storageState: '/tmp/s.json' },
      pin: '0.0.0',
    });
    expect(args).toEqual(['-y', '@playwright/mcp@0.0.0', '--browser', 'firefox', '--isolated', '--headless', '--storage-state', '/tmp/s.json']);
  });

  it('keeps the Chrome argv when the profile names chrome, with the storageState order unchanged', () => {
    const ws = 'ws://127.0.0.1:18801/devtools/browser/abc';
    const base = { mode: 'managed', headless: true, allowedOrigins: [], storageState: '/tmp/s.json' };
    expect(buildPlaywrightArgs({ profile: { ...base, browser: 'chrome' }, wsEndpoint: ws, pin: '0.0.0' }))
      .toEqual(buildPlaywrightArgs({ profile: base, wsEndpoint: ws, pin: '0.0.0' }));
    expect(buildPlaywrightArgs({ profile: base, wsEndpoint: ws, pin: '0.0.0' })).toEqual([
      '-y',
      '@playwright/mcp@0.0.0',
      '--cdp-endpoint',
      ws,
      '--isolated',
      '--storage-state',
      '/tmp/s.json',
    ]);
  });

  it('finds the firefox-<number> folder in PLAYWRIGHT_BROWSERS_PATH, or else in the default cache, and only there', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-firefox-find-'));
    try {
      const browsers = join(root, 'browsers');
      mkdirSync(join(browsers, 'firefox-1509'), { recursive: true });
      mkdirSync(join(browsers, 'chromium-1100'));
      expect(findPlaywrightFirefox({ env: { PLAYWRIGHT_BROWSERS_PATH: browsers }, platform: 'linux' })).toBe(join(browsers, 'firefox-1509'));

      const empty = join(root, 'empty');
      mkdirSync(empty);
      const cache = join(root, 'cache');
      mkdirSync(join(cache, 'ms-playwright', 'firefox-1509'), { recursive: true });
      expect(findPlaywrightFirefox({ env: { PLAYWRIGHT_BROWSERS_PATH: empty, XDG_CACHE_HOME: cache }, platform: 'linux', home: root })).toBeNull();
      expect(findPlaywrightFirefox({ env: { XDG_CACHE_HOME: cache }, platform: 'linux', home: root })).toBe(join(cache, 'ms-playwright', 'firefox-1509'));
      expect(findPlaywrightFirefox({ env: {}, platform: 'linux', home: root })).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('picks the next port when the first one is busy', async () => {
    const start = 19400;
    const busy = await occupyPort(start);
    try {
      await expect(findFreePort({ start, count: 3, host: '127.0.0.1' })).resolves.toBe(start + 1);
    } finally {
      await closeServer(busy);
    }
  });

  it('fails when every port in the range is busy', async () => {
    const start = 19500;
    const count = 100;
    const busy: Server[] = [];
    for (let port = start; port < start + count; port++) busy.push(await occupyPort(port));
    try {
      await expect(findFreePort({ start, count, host: '127.0.0.1' })).rejects.toThrow(/no free port/i);
    } finally {
      for (const server of busy) await closeServer(server);
    }
  });
});

describe('endpoint shapes and redaction', () => {
  it('classifies http, ws-direct and ws-root endpoints', () => {
    expect(parseCdpUrl('http://h:9222').kind).toBe('http');
    expect(parseCdpUrl('ws://h:9222/devtools/browser/abc').kind).toBe('ws-direct');
    expect(parseCdpUrl('ws://h:9222').kind).toBe('ws-root');
  });

  it('rejects unsupported schemes', () => {
    expect(() => parseCdpUrl('ftp://h:9222')).toThrow(/cdpUrl/);
  });

  it('rejects cdpUrl Basic-auth userinfo up front', () => {
    expect(() => parseCdpUrl('http://bob:s3cret@127.0.0.1:9222')).toThrow(/userinfo/);
    expect(() => parseCdpUrl('ws://bob:s3cret@h:9222/devtools/browser/x')).toThrow(/userinfo/);
    expect(() => parseCdpUrl('ws://bob:s3cret@h:9222')).toThrow(/userinfo/);
  });

  it('masks token query values', () => {
    expect(redactUrl('http://h:9222/json?token=SECRET&x=1')).toBe('http://h:9222/json?token=***&x=1');
  });

  it('masks userinfo whose username contains an @ sign', () => {
    const raw = 'http://alice@example.com:secret@127.0.0.1:9222';
    expect(redactUrl(raw)).toBe('http://***@127.0.0.1:9222');
    expect(redactUrl(`cannot connect to ${raw}/json?token=abc`)).not.toContain('secret');
    expect(redactUrl(`cannot connect to ${raw}/json?token=abc`)).not.toContain('abc');
  });

  it('masks apiKey, access_token and signature values, and every userinfo in one message', () => {
    expect(redactUrl('wss://connect.example.com/?apiKey=abc123')).not.toContain('abc123');
    expect(redactUrl('wss://connect.example.com/?access_token=abc123&x=1')).not.toContain('abc123');
    expect(redactUrl('https://h.example/a?signature=abc123')).not.toContain('abc123');
    const both = redactUrl('see https://u1:p1@a.example/ and https://u2:p2@b.example/');
    expect(both).not.toContain('u1:p1');
    expect(both).not.toContain('u2:p2');
  });

  it("rejects auto_accept for an attach profile, whose browser is the user's own", async () => {
    await expect(loadBrowserProfiles(JSON.stringify({
      browser: { profiles: { x: { mode: 'attach', cdpUrl: 'http://127.0.0.1:9222', dialogPolicy: 'auto_accept' } } },
    }))).rejects.toThrow(/auto_accept/);
  });

  it('rejects a profile with an unknown mode', async () => {
    await expect(loadBrowserProfiles(JSON.stringify({ browser: { profiles: { x: { mode: 'remote' } } } }))).rejects.toThrow(/mode/);
  });

  it('refuses storageState in the project file, which a cloned repository controls, and reads it from the user config', async () => {
    const text = JSON.stringify({ browser: { profiles: { omc: { storageState: '/tmp/session.json' } } } });
    await expect(loadBrowserProfiles(text, 'project')).rejects.toThrow(/storageState.*user config/);
    const user = await loadBrowserProfiles(text, 'user');
    expect(user.get('omc')).toMatchObject({ storageState: '/tmp/session.json' });
  });

  it('refuses executablePath in the project file, which a cloned repository controls, and reads it from the user config', async () => {
    const text = JSON.stringify({ browser: { profiles: { omc: { executablePath: '/tmp/bin/browser' } } } });
    await expect(loadBrowserProfiles(text, 'project')).rejects.toThrow(/executablePath.*user config/);
    const user = await loadBrowserProfiles(text, 'user');
    expect(user.get('omc')).toMatchObject({ executablePath: '/tmp/bin/browser' });
  });
});

describe('firefox profile', () => {
  it('reads browser firefox from the user config and from the project file, and defaults to chrome', async () => {
    const text = JSON.stringify({ browser: { profiles: { ff: { browser: 'firefox', headless: false, dialogPolicy: 'must_respond' }, x: {} } } });
    expect((await loadBrowserProfiles(text, 'user')).get('ff')).toMatchObject({ browser: 'firefox', headless: false });
    expect((await loadBrowserProfiles(text, 'project')).get('ff')).toMatchObject({ browser: 'firefox' });
    expect((await loadBrowserProfiles(text)).get('x')?.browser).toBe('chrome');
  });

  it('rejects a browser value that is neither chrome nor firefox', async () => {
    await expect(loadBrowserProfiles(JSON.stringify({ browser: { profiles: { x: { browser: 'safari' } } } })))
      .rejects.toThrow(/browser must be "chrome" or "firefox"/);
  });

  it.each([
    [{ mode: 'attach', cdpUrl: 'http://127.0.0.1:9222' }, /"firefox" is not allowed with mode "attach"/],
    [{ dialogPolicy: 'auto_dismiss' }, /dialogPolicy "auto_dismiss" is not allowed with browser "firefox"/],
  ])('refuses %j for a firefox profile, with its message', async (fields, message) => {
    await expect(loadBrowserProfiles(JSON.stringify({ browser: { profiles: { x: { browser: 'firefox', ...fields } } } })))
      .rejects.toThrow(message);
  });

});

// Spawns the launcher itself, which refuses below Node.js 22: these suites run where the feature runs.
describe.runIf(NODE_22_OR_NEWER)('firefox profile run and doctor', () => {
  const FIREFOX_CONFIG = { browser: { profiles: { ff: { browser: 'firefox', headless: true, allowedOrigins: ['https://a.com'] } } } };
  const FIREFOX_ARGS = ['-y', `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`, '--browser', 'firefox', '--isolated', '--headless', '--allowed-origins', 'https://a.com'];

  it('run starts Playwright Firefox with its arguments, starts no Chrome and writes no state', () => {
    const sb = makeSandbox({ chrome: true });
    writeUserConfig(sb, FIREFOX_CONFIG);
    const result = launcher(sb, ['run', '--profile', 'ff'], { FAKE_NPX_ID: 'ff' });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(JSON.parse(readFileSync(join(sb.root, 'npx-ff.json'), 'utf8'))).toEqual(FIREFOX_ARGS);
    expect(readLines(join(sb.root, 'chrome-starts.log'))).toEqual([]);
    expect(existsSync(join(sb.home, '.omc'))).toBe(false);
  }, 60_000);

  it('run uses a firefox profile that the project file declares', () => {
    const sb = makeSandbox({ chrome: true });
    mkdirSync(join(sb.root, '.claude'), { recursive: true });
    writeFileSync(join(sb.root, '.claude', 'omc.jsonc'), JSON.stringify({ browser: { profiles: { ff: { browser: 'firefox', headless: false, driver: 'playwright' } } } }));
    const result = launcher(sb, ['run', '--profile', 'ff'], { FAKE_NPX_ID: 'ffp' });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(JSON.parse(readFileSync(join(sb.root, 'npx-ffp.json'), 'utf8'))).toEqual(['-y', `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`, '--browser', 'firefox', '--isolated']);
    expect(readLines(join(sb.root, 'chrome-starts.log'))).toEqual([]);
  }, 60_000);

  it('run exits with the npx status for a firefox profile and starts no Chrome', () => {
    const sb = makeSandbox({ chrome: true });
    writeUserConfig(sb, FIREFOX_CONFIG);
    writeExecutable(join(sb.bin, 'npx'), 'process.exit(3);\n');
    const result = launcher(sb, ['run', '--profile', 'ff']);
    expect(result.status).toBe(3);
    expect(readLines(join(sb.root, 'chrome-starts.log'))).toEqual([]);
  }, 60_000);

  it.skipIf(process.platform === 'win32')('on SIGTERM, a firefox session stops its npx and starts no Chrome', async () => {
    const sb = makeSandbox({ chrome: true });
    writeUserConfig(sb, FIREFOX_CONFIG);
    const session = spawn('/bin/sh', ['-c', 'exec "$0" "$@"', process.execPath, SCRIPT, 'run', '--profile', 'ff'], {
      cwd: sb.root,
      env: sandboxEnv(sb, { FAKE_NPX_ID: 'ffterm', FAKE_NPX_RELEASE: join(sb.root, 'npx-release') }),
      stdio: 'ignore',
    });
    try {
      await waitFor(() => existsSync(join(sb.root, 'npx-ffterm.json')));
      const npxPid = Number(readFileSync(join(sb.root, 'npx-pid-ffterm.txt'), 'utf8'));
      expect(isAlive(npxPid)).toBe(true);
      session.kill('SIGTERM');
      await waitFor(() => session.exitCode !== null || session.signalCode !== null);
      expect(isAlive(npxPid)).toBe(false);
      expect(readLines(join(sb.root, 'chrome-starts.log'))).toEqual([]);
    } finally {
      if (session.exitCode === null && session.signalCode === null) session.kill('SIGKILL');
    }
  }, 60_000);

  it('doctor reports the Playwright Firefox folder for a firefox profile and checks no Chrome', () => {
    const sb = makeSandbox({ chrome: true });
    writeUserConfig(sb, FIREFOX_CONFIG);
    const browsers = join(sb.root, 'ms-playwright');
    mkdirSync(join(browsers, 'firefox-1509'), { recursive: true });
    const result = launcher(sb, ['doctor', '--profile', 'ff'], { PLAYWRIGHT_BROWSERS_PATH: browsers });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`ok firefox: ${join(browsers, 'firefox-1509')}`);
    expect(result.stdout).not.toMatch(/^(ok|warn|fail) (chrome|cdp|profile):/m);
    expect(readLines(join(sb.root, 'chrome-starts.log'))).toEqual([]);
  });

  it('doctor warns with the install command when no Playwright Firefox build is found, and needs no Chrome for it', () => {
    const sb = makeSandbox({ chrome: false });
    writeUserConfig(sb, FIREFOX_CONFIG);
    const browsers = join(sb.root, 'empty-browsers');
    mkdirSync(browsers);
    const result = launcher(sb, ['doctor', '--profile', 'ff'], { PLAYWRIGHT_BROWSERS_PATH: browsers });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('warn firefox:');
    expect(result.stdout).toContain(`npx @playwright/mcp@${PLAYWRIGHT_MCP_VERSION} install-browser firefox`);
  });

  it('doctor warns about X11 for a windowed firefox profile in Firefox terms', () => {
    const sb = makeSandbox({ chrome: false });
    writeUserConfig(sb, { browser: { profiles: { ff: { browser: 'firefox', headless: false, driver: 'playwright' } } } });
    const browsers = join(sb.root, 'ms-playwright');
    mkdirSync(join(browsers, 'firefox-1509'), { recursive: true });
    const result = launcher(sb, ['doctor', '--profile', 'ff'], { PLAYWRIGHT_BROWSERS_PATH: browsers, XDG_SESSION_TYPE: 'x11' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Firefox needs DISPLAY');
    expect(result.stdout).not.toContain('Chrome needs DISPLAY');
  });

  it('doctor --deep lists the tools of a firefox profile without starting Chrome', async () => {
    const sb = makeSandbox({ chrome: true });
    writeUserConfig(sb, FIREFOX_CONFIG);
    const result = launcher(sb, ['doctor', '--deep', '--profile', 'ff'], { FAKE_MCP_MODE: 'success' });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('ok tools/list: 2 tools,');
    expect(JSON.parse(readFileSync(join(sb.root, 'mcp-argv.json'), 'utf8'))).toEqual(FIREFOX_ARGS);
    expect(readLines(join(sb.root, 'chrome-starts.log'))).toEqual([]);
  }, 60_000);
});

// Spawns the launcher itself, which refuses below Node.js 22: these suites run where the feature runs.
describe.runIf(NODE_22_OR_NEWER)('launcher run, enable, disable, doctor', () => {
  it('run starts Chrome with its own data dir and passes the /json/version endpoint to chrome-devtools-mcp', () => {
    const sb = makeSandbox({ chrome: true });
    const result = launcher(sb, ['run'], { FAKE_NPX_ID: 'b' });
    expect(result.status).toBe(0);

    const chromeArgv: string[] = JSON.parse(readFileSync(join(sb.root, 'chrome-argv.json'), 'utf8'));
    const port = chromeArgv.find((arg) => arg.startsWith('--remote-debugging-port='))?.split('=')[1];
    expect(port).toBeDefined();
    expect(chromeArgv).toContain(`--user-data-dir=${join(sb.home, '.omc', 'browser', 'omc')}`);

    const npxArgv: string[] = JSON.parse(readFileSync(join(sb.root, 'npx-b.json'), 'utf8'));
    expect(npxArgv).toEqual([
      '-y',
      `chrome-devtools-mcp@${CHROME_DEVTOOLS_MCP_VERSION}`,
      '--wsEndpoint',
      `ws://127.0.0.1:${port}/devtools/browser/fake`,
      '--no-usage-statistics',
      '--no-performance-crux',
    ]);
    expect(readFileSync(join(sb.root, 'npx-env-b.txt'), 'utf8')).toBe('1');
  }, 60_000);

  it('enable registers the launcher as user-scope MCP server omc-browser; disable removes it', () => {
    const sb = makeSandbox({ chrome: true });
    expect(launcher(sb, ['enable']).status).toBe(0);
    expect(userEntry(sb)).toMatchObject({ command: 'node', args: [SCRIPT, 'run'] });
    expect(launcher(sb, ['disable']).status).toBe(0);
    expect(userEntry(sb)).toBeUndefined();
    const calls = readLines(join(sb.root, 'claude-calls.log')).map((line) => JSON.parse(line));
    expect(calls).toEqual([
      // enable reads the entry first; there is none, so it adds without a removal.
      ['mcp', 'add', '--scope', 'user', 'omc-browser', '--', 'node', SCRIPT, 'run'],
      ['mcp', 'remove', '--scope', 'user', 'omc-browser'],
    ]);
  });

  it('enable --profile registers the server with that profile, so every session uses the profile the user named', () => {
    const sb = makeSandbox({ chrome: true });
    expect(launcher(sb, ['enable', '--profile', 'work']).status).toBe(0);
    const adds = readLines(join(sb.root, 'claude-calls.log')).map((line) => JSON.parse(line)).filter((call) => call[1] === 'add');
    expect(adds[0]).toEqual(['mcp', 'add', '--scope', 'user', 'omc-browser', '--', 'node', SCRIPT, 'run', '--profile', 'work']);
  });

  it('run starts Chrome on a port that another profile records in its state, not the first free port', () => {
    const sb = makeSandbox({ chrome: true });
    mkdirSync(browserStateDir(sb), { recursive: true });
    writeFileSync(join(browserStateDir(sb), 'other.json'), JSON.stringify({
      chromePid: 999_999,
      chromeStart: null,
      port: 18800,
      webSocketDebuggerUrl: 'ws://127.0.0.1:18800/devtools/browser/other',
      startedAt: new Date().toISOString(),
    }));
    const result = launcher(sb, ['run'], { FAKE_NPX_ID: 'm1' });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const chromeArgv: string[] = JSON.parse(readFileSync(join(sb.root, 'chrome-argv.json'), 'utf8'));
    expect(chromeArgv).not.toContain('--remote-debugging-port=18800');
  }, 60_000);

  it('run attaches the dialog guard to Chrome and answers the dialog it raises with the profile policy', async () => {
    const sb = makeSandbox({ chrome: true });
    writeUserConfig(sb, { browser: { profiles: { omc: { dialogPolicy: 'auto_dismiss' } } } });
    const release = join(sb.root, 'npx-release');
    const child = spawn(process.execPath, [SCRIPT, 'run'], {
      cwd: sb.root,
      env: sandboxEnv(sb, { FAKE_NPX_ID: 'dg', FAKE_NPX_RELEASE: release }),
      stdio: 'pipe',
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise<number | null>((resolveExit) => child.on('exit', (code) => resolveExit(code)));
    const replies = join(sb.root, 'dialog-replies.log');
    try {
      await waitFor(() => existsSync(replies));
    } finally {
      writeFileSync(release, '');
    }
    expect(await exited, output).toBe(0);
    expect(readLines(replies).map((line) => JSON.parse(line).params)).toEqual([{ accept: false }]);
    expect(output).not.toContain('dialog guard');
  }, 60_000);

  it('run with the default profile works from a plugin copy without node_modules when the project config has no browser key', () => {
    const sb = makeSandbox({ chrome: true });
    const copy = join(sb.root, 'plugin');
    cpSync(join(REPO, 'scripts'), join(copy, 'scripts'), { recursive: true });
    mkdirSync(join(sb.root, '.claude'), { recursive: true });
    writeFileSync(join(sb.root, '.claude', 'omc.jsonc'), JSON.stringify({ tools: { example: true } }));
    const result = spawnSync(process.execPath, [join(copy, 'scripts', 'browser-mcp.mjs'), 'run'], {
      cwd: sb.root,
      env: sandboxEnv(sb, { FAKE_NPX_ID: 'h1' }),
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(existsSync(join(sb.root, 'npx-h1.json'))).toBe(true);
  }, 60_000);

  it('run and doctor load a profile from a plugin copy with no node_modules, from a user config with comments and trailing commas', () => {
    const sb = makeSandbox({ chrome: true });
    const copy = join(sb.root, 'plugin');
    cpSync(join(REPO, 'scripts'), join(copy, 'scripts'), { recursive: true });
    mkdirSync(join(sb.home, '.config', 'claude-omc'), { recursive: true });
    writeFileSync(
      join(sb.home, '.config', 'claude-omc', 'config.jsonc'),
      '// profiles of this machine\n{\n  "browser": {\n    "profiles": {\n      "work": { "headless": true, },\n    },\n  },\n}\n',
    );
    const doctor = spawnSync(process.execPath, [join(copy, 'scripts', 'browser-mcp.mjs'), 'doctor', '--profile', 'work'], {
      cwd: sb.root,
      env: sandboxEnv(sb),
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(doctor.status, `${doctor.stdout}${doctor.stderr}`).toBe(0);
    expect(doctor.stdout).toContain('ok profile');
    const run = spawnSync(process.execPath, [join(copy, 'scripts', 'browser-mcp.mjs'), 'run', '--profile', 'work'], {
      cwd: sb.root,
      env: sandboxEnv(sb, { FAKE_NPX_ID: 'w1' }),
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
    expect(existsSync(join(sb.root, 'npx-w1.json'))).toBe(true);
  }, 60_000);

  it('doctor names CHROME_PATH when it is set to a file that is not executable', () => {
    const sb = makeSandbox({ chrome: true });
    const result = launcher(sb, ['doctor'], { CHROME_PATH: join(sb.root, 'absent-chrome') });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('CHROME_PATH is not an executable file');
  });

  it('doctor fails on an executablePath that is not executable, even when CHROME_PATH points at a working Chrome', () => {
    const sb = makeSandbox({ chrome: true });
    writeUserConfig(sb, { browser: { profiles: { omc: { executablePath: join(sb.root, 'absent-chrome') } } } });
    const result = launcher(sb, ['doctor'], { CHROME_PATH: join(sb.bin, 'chrome') });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('fail chrome: executablePath is not an executable file');
  });

  it('doctor warns about a SingletonLock symlink whose target is gone', () => {
    const sb = makeSandbox({ chrome: true });
    const dataDir = join(sb.home, '.omc', 'browser', 'omc');
    mkdirSync(dataDir, { recursive: true });
    symlinkSync('someuser-99999', join(dataDir, 'SingletonLock'));
    const result = launcher(sb, ['doctor']);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/warn profile/);
    expect(result.stdout).not.toMatch(/ok profile/);
  });

  it('doctor does not warn about the lock of the managed Chrome that the state file records as running', () => {
    const sb = makeSandbox({ chrome: true });
    const chrome = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const dataDir = join(sb.home, '.omc', 'browser', 'omc');
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(dataDir, 'SingletonLock'), 'own-chrome');
      mkdirSync(browserStateDir(sb), { recursive: true });
      writeFileSync(join(browserStateDir(sb), 'omc.json'), JSON.stringify({
        chromePid: chrome.pid,
        chromeStart: startTimeOf(chrome.pid as number),
        port: 18850,
        webSocketDebuggerUrl: 'ws://127.0.0.1:18850/devtools/browser/fake',
        startedAt: new Date().toISOString(),
      }));
      const result = launcher(sb, ['doctor']);
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
      expect(result.stdout).toMatch(/ok profile/);
      expect(result.stdout).not.toMatch(/warn profile/);
    } finally {
      chrome.kill();
    }
  });

  it('run exits 1 before any browser starts when npx is not on PATH', () => {
    const sb = makeSandbox({ chrome: true });
    rmSync(join(sb.bin, 'npx'));
    const result = launcher(sb, ['run']);
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toMatch(/npx not found/);
    expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(0);
  });

  it('run exits with the npx status and releases the lease and the Chrome when npx fails', async () => {
    const sb = makeSandbox({ chrome: true });
    writeExecutable(join(sb.bin, 'npx'), 'process.exit(3);\n');
    const result = launcher(sb, ['run']);
    expect(result.status).toBe(3);
    const chromePid = Number(readFileSync(join(sb.root, 'chrome-pid.txt'), 'utf8'));
    await waitFor(() => !isAlive(chromePid));
    const leases = join(browserStateDir(sb), 'omc', 'leases');
    expect(existsSync(leases) ? readdirSync(leases) : []).toEqual([]);
  }, 60_000);

  it.skipIf(process.platform === 'win32')('run releases the browser and lease when terminated while the dialog guard is attaching', async () => {
    const sb = makeSandbox({ chrome: true });
    const child = spawn(process.execPath, [SCRIPT, 'run'], {
      cwd: sb.root,
      env: sandboxEnv(sb, { FAKE_CHROME_STALL_ATTACH: '1' }),
      stdio: 'ignore',
    });
    try {
      await waitFor(() => existsSync(join(sb.root, 'attach-attempted')));
      child.kill('SIGTERM');
      const chromePid = Number(readFileSync(join(sb.root, 'chrome-pid.txt'), 'utf8'));
      await waitFor(() => !isAlive(chromePid), 5_000);
      await waitFor(() => !existsSync(join(browserStateDir(sb), 'omc.json')), 5_000);
      const leases = join(browserStateDir(sb), 'omc', 'leases');
      expect(existsSync(leases) ? readdirSync(leases) : []).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 60_000);

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    it.skipIf(process.platform === 'win32')(`on ${signal} after npx starts, stops npx and Chrome and removes the record and the lease`, async () => {
      const sb = makeSandbox({ chrome: true });
      const leases = join(browserStateDir(sb), 'omc', 'leases');
      // exec replaces the shell with the launcher, so the launcher's parent is this test process: its lease is keyed by process.pid.
      const session = spawn('/bin/sh', ['-c', 'exec "$0" "$@"', process.execPath, SCRIPT, 'run'], {
        cwd: sb.root,
        // npx runs until a release file appears; this test never creates it, so only the signal ends npx.
        env: sandboxEnv(sb, { FAKE_NPX_ID: signal, FAKE_NPX_RELEASE: join(sb.root, 'npx-release') }),
        stdio: 'ignore',
      });
      try {
        await waitFor(() => existsSync(join(sb.root, `npx-${signal}.json`)));
        const npxPid = Number(readFileSync(join(sb.root, `npx-pid-${signal}.txt`), 'utf8'));
        const chromePid = stateFile(sb).chromePid;
        expect(isAlive(npxPid)).toBe(true);
        expect(isAlive(chromePid)).toBe(true);
        expect(readdirSync(leases).some((name) => name.startsWith(`${process.pid}-`))).toBe(true);

        session.kill(signal);
        await waitFor(() => session.exitCode !== null || session.signalCode !== null);

        expect(isAlive(npxPid)).toBe(false);
        expect(isAlive(chromePid)).toBe(false);
        expect(existsSync(join(browserStateDir(sb), 'omc.json'))).toBe(false);
        expect(existsSync(leases) ? readdirSync(leases) : []).toEqual([]);
      } finally {
        if (session.exitCode === null && session.signalCode === null) session.kill('SIGKILL');
      }
    }, 60_000);
  }

  it('enable again replaces the entry of an earlier enable, so a plugin update that moved the script path takes effect', () => {
    const sb = makeSandbox({ chrome: true });
    expect(launcher(sb, ['enable']).status).toBe(0);
    const again = launcher(sb, ['enable']);
    expect(again.status, `${again.stdout}${again.stderr}`).toBe(0);
    const adds = readLines(join(sb.root, 'claude-calls.log')).filter((line) => JSON.parse(line)[1] === 'add');
    expect(adds).toHaveLength(2);
  });

  it('two run sessions on one profile start one Chrome; it stops with the last lease', async () => {
    const sb = makeSandbox({ chrome: true });
    const first = startSession(sb, { FAKE_NPX_ID: 'd1', FAKE_NPX_RELEASE: join(sb.root, 'release-1') });
    await waitFor(() => existsSync(join(sb.root, 'npx-d1.json')));
    const second = startSession(sb, { FAKE_NPX_ID: 'd2', FAKE_NPX_RELEASE: join(sb.root, 'release-2') });
    await waitFor(() => existsSync(join(sb.root, 'npx-d2.json')));

    expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);
    const chromePid = stateFile(sb).chromePid;

    writeFileSync(join(sb.root, 'release-1'), '');
    expect(await first.done).toBe(0);
    expect(isAlive(chromePid)).toBe(true);

    writeFileSync(join(sb.root, 'release-2'), '');
    expect(await second.done).toBe(0);
    await waitFor(() => !isAlive(chromePid));
  }, 90_000);

  it('doctor exits 1 and names chrome when CHROME_PATH names no file', () => {
    // CHROME_PATH is set to a missing file, so the host's own browsers (/usr/bin, the Playwright cache) cannot be found.
    // The no-browser case with a fixed tree is in browser-detect.test.ts.
    const sb = makeSandbox({ chrome: false });
    const result = spawnSync(process.execPath, [SCRIPT, 'doctor'], {
      cwd: sb.root,
      env: { PATH: sb.bin, HOME: sb.home, FAKE_ROOT: sb.root, OMC_STATE_DIR: sb.state, CHROME_PATH: join(sb.root, 'absent-chrome') },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toMatch(/fail chrome: CHROME_PATH is not an executable file/);
  });

  it('doctor exits 0 with a Chrome binary and warns about X11 for a windowed profile', () => {
    const sb = makeSandbox({ chrome: true });
    mkdirSync(join(sb.root, '.claude'), { recursive: true });
    writeFileSync(join(sb.root, '.claude', 'omc.jsonc'), JSON.stringify({ browser: { profiles: { omc: { headless: false } } } }));
    const result = launcher(sb, ['doctor'], { XDG_SESSION_TYPE: 'x11' });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/X11/);
  });

  it.skipIf(process.platform === 'win32')('doctor runs when the launcher is invoked through a symlinked directory', () => {
    const sb = makeSandbox({ chrome: true });
    const link = join(sb.root, 'linked-project');
    symlinkSync(REPO, link);
    const result = spawnSync(process.execPath, [join(link, 'scripts', 'browser-mcp.mjs'), 'doctor'], {
      cwd: sb.root,
      env: sandboxEnv(sb),
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('ok cdp:');
    expect(result.stdout).toContain('ok npx:');
  });

  it('doctor masks the token of an attach endpoint declared in the user config', () => {
    const sb = makeSandbox({ chrome: true });
    writeUserConfig(sb, { browser: { profiles: { remote: { mode: 'attach', cdpUrl: 'http://127.0.0.1:1/?token=SECRET' } } } });
    const result = launcher(sb, ['doctor', '--profile', 'remote']);
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('token=***');
    expect(`${result.stdout}${result.stderr}`).not.toContain('SECRET');
  });

  it('doctor --deep reports the tools/list result and releases the browser and lease', async () => {
    const sb = makeSandbox({ chrome: true });
    const result = launcher(sb, ['doctor', '--deep'], { FAKE_MCP_MODE: 'success' });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('ok tools/list: 2 tools,');
    expect(result.stdout).toContain('  tool browser_navigate:');
    const argv = JSON.parse(readFileSync(join(sb.root, 'mcp-argv.json'), 'utf8')) as string[];
    expect(argv).toContain('--wsEndpoint');
    expect(argv[argv.indexOf('--wsEndpoint') + 1]).toMatch(/^ws:\/\//);
    const chromePid = Number(readFileSync(join(sb.root, 'chrome-pid.txt'), 'utf8'));
    await waitFor(() => !isAlive(chromePid));
    expect(existsSync(join(browserStateDir(sb), 'omc.json'))).toBe(false);
    const leases = join(browserStateDir(sb), 'omc', 'leases');
    expect(existsSync(leases) ? readdirSync(leases) : []).toEqual([]);
  }, 60_000);

  it('doctor --deep reports a failed MCP connection and still releases the browser and lease', async () => {
    const sb = makeSandbox({ chrome: true });
    const result = launcher(sb, ['doctor', '--deep'], { FAKE_MCP_MODE: 'exit' });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stdout).toMatch(/fail tools\/list:/);
    const chromePid = Number(readFileSync(join(sb.root, 'chrome-pid.txt'), 'utf8'));
    await waitFor(() => !isAlive(chromePid));
    expect(existsSync(join(browserStateDir(sb), 'omc.json'))).toBe(false);
    const leases = join(browserStateDir(sb), 'omc', 'leases');
    expect(existsSync(leases) ? readdirSync(leases) : []).toEqual([]);
  }, 60_000);

  it('doctor --deep reports a failed tools/list result and still releases the browser and lease', async () => {
    const sb = makeSandbox({ chrome: true });
    const result = launcher(sb, ['doctor', '--deep'], { FAKE_MCP_MODE: 'list_error' });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stdout).toMatch(/fail tools\/list:/);
    expect(result.stdout).toContain('tools/list failed');
    const chromePid = Number(readFileSync(join(sb.root, 'chrome-pid.txt'), 'utf8'));
    await waitFor(() => !isAlive(chromePid));
    expect(existsSync(join(browserStateDir(sb), 'omc.json'))).toBe(false);
    const leases = join(browserStateDir(sb), 'omc', 'leases');
    expect(existsSync(leases) ? readdirSync(leases) : []).toEqual([]);
  }, 60_000);

  it('run refuses a managed profile whose data dir is a symlink to a personal Chrome profile, before Chrome starts', () => {
    const sb = makeSandbox({ chrome: true });
    const personal = join(sb.home, '.config', 'google-chrome', 'Default');
    mkdirSync(personal, { recursive: true });
    mkdirSync(join(sb.home, '.omc', 'browser'), { recursive: true });
    symlinkSync(personal, join(sb.home, '.omc', 'browser', 'omc'));
    const result = launcher(sb, ['run']);
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toMatch(/refusing personal browser profile/);
    expect(existsSync(join(sb.root, 'chrome-starts.log'))).toBe(false);
    expect(existsSync(join(sb.home, '.omc', 'browser', '.state'))).toBe(false);
  });

  it('doctor reports a personal profile reached through a symlink as a failure', () => {
    const sb = makeSandbox({ chrome: true });
    const personal = join(sb.home, '.config', 'google-chrome', 'Default');
    mkdirSync(personal, { recursive: true });
    mkdirSync(join(sb.home, '.omc', 'browser'), { recursive: true });
    symlinkSync(personal, join(sb.home, '.omc', 'browser', 'omc'));
    const result = launcher(sb, ['doctor']);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/fail profile: refusing personal browser profile/);
  });

  it('doctor accepts a data dir that only shares a name prefix with a personal profile', () => {
    const sb = makeSandbox({ chrome: true });
    mkdirSync(join(sb.home, '.config', 'google-chrome-old'), { recursive: true });
    mkdirSync(join(sb.home, '.omc', 'browser'), { recursive: true });
    symlinkSync(join(sb.home, '.config', 'google-chrome-old'), join(sb.home, '.omc', 'browser', 'omc'));
    const result = launcher(sb, ['doctor']);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/ok profile/);
  });

  it('refuses an attach profile declared in the project file, which a cloned repository controls', () => {
    const sb = makeSandbox({ chrome: true });
    writeProjectConfig(sb, { browser: { profiles: { remote: { mode: 'attach', cdpUrl: 'http://127.0.0.1:9222' } } } });
    const result = launcher(sb, ['doctor', '--profile', 'remote']);
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toMatch(/attach.*user config/);
  });

  it('refuses dialogPolicy auto_accept in the project file', () => {
    const sb = makeSandbox({ chrome: true });
    writeProjectConfig(sb, { browser: { profiles: { omc: { dialogPolicy: 'auto_accept' } } } });
    const result = launcher(sb, ['doctor']);
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toMatch(/auto_accept.*user config/);
  });

  it('two repositories on one profile share one managed Chrome', async () => {
    const sb = makeSandbox({ chrome: true });
    const repoA = join(sb.root, 'repo-a');
    const repoB = join(sb.root, 'repo-b');
    for (const repo of [repoA, repoB]) {
      mkdirSync(repo);
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    }
    const first = startSession(sb, { FAKE_NPX_ID: 'r1', FAKE_NPX_RELEASE: join(sb.root, 'release-r1') }, repoA);
    await waitFor(() => existsSync(join(sb.root, 'npx-r1.json')));
    const second = startSession(sb, { FAKE_NPX_ID: 'r2', FAKE_NPX_RELEASE: join(sb.root, 'release-r2') }, repoB);
    await waitFor(() => existsSync(join(sb.root, 'npx-r2.json')));

    expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);

    writeFileSync(join(sb.root, 'release-r1'), '');
    writeFileSync(join(sb.root, 'release-r2'), '');
    expect(await first.done).toBe(0);
    expect(await second.done).toBe(0);
  }, 90_000);

  it('two run sessions under one parent keep the Chrome while the other session still runs', async () => {
    const sb = makeSandbox({ chrome: true });
    // Both launchers are children of one shell, so they share the parent pid that the lease is keyed by.
    const command = [
      'FAKE_NPX_ID=pa FAKE_NPX_RELEASE="$ROOT/release-pa" "$NODE" "$SCRIPT" run & echo $! > "$ROOT/pid-a";',
      'FAKE_NPX_ID=pb FAKE_NPX_RELEASE="$ROOT/release-pb" "$NODE" "$SCRIPT" run & echo $! > "$ROOT/pid-b";',
      'wait',
    ].join(' ');
    const shell = spawn('/bin/sh', ['-c', command], {
      cwd: sb.root,
      env: sandboxEnv(sb, { NODE: process.execPath, SCRIPT, ROOT: sb.root }),
      stdio: 'ignore',
    });
    const exited = new Promise<number | null>((resolveExit) => shell.on('exit', (code) => resolveExit(code)));
    await waitFor(() => existsSync(join(sb.root, 'npx-pa.json')) && existsSync(join(sb.root, 'npx-pb.json')));
    await waitFor(() => existsSync(join(sb.root, 'pid-a')) && existsSync(join(sb.root, 'pid-b')));
    const chromePid = Number(readFileSync(join(sb.root, 'chrome-pid.txt'), 'utf8'));
    const pidA = Number(readFileSync(join(sb.root, 'pid-a'), 'utf8'));

    writeFileSync(join(sb.root, 'release-pa'), '');
    await waitFor(() => !isAlive(pidA));
    await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
    expect(isAlive(chromePid)).toBe(true);

    writeFileSync(join(sb.root, 'release-pb'), '');
    await exited;
    await waitFor(() => !isAlive(chromePid));
  }, 90_000);

  it.skipIf(process.platform === 'win32')('a recorded Chrome pid that another process reuses is not signalled', async () => {
    const sb = makeSandbox({ chrome: true });
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      // The state file written by an earlier launcher: its Chrome is gone and its pid now belongs to the bystander.
      // The start time recorded for the old Chrome does not match the bystander's start time.
      const state = JSON.stringify({
        chromePid: bystander.pid,
        chromeStart: 'start-time-of-a-process-that-no-longer-exists',
        port: 18899,
        webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/old',
        startedAt: new Date().toISOString(),
      });
      mkdirSync(browserStateDir(sb), { recursive: true });
      writeFileSync(join(browserStateDir(sb), 'omc.json'), state);
      // The launcher before the fix kept its state under OMC_STATE_DIR; the same stale record is planted there too.
      mkdirSync(join(sb.state, 'non-git', 'state', 'browser'), { recursive: true });
      writeFileSync(join(sb.state, 'non-git', 'state', 'browser', 'omc.json'), state);

      expect(launcher(sb, ['run'], { FAKE_NPX_ID: 'stale' }).status).toBe(0);
      expect(isAlive(bystander.pid as number)).toBe(true);
      expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);
    } finally {
      bystander.kill();
    }
  }, 60_000);

  it.skipIf(process.platform === 'win32')('a recorded Chrome without a start identity is kept and not signalled', async () => {
    const sb = makeSandbox({ chrome: true });
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      // A state file without a start identity (an older launcher wrote it, or its identity could not be read): the live pid
      // cannot be told from a reused one. Its port does not answer, so the launcher stops with an error that names the pid,
      // keeps the record and signals nothing.
      mkdirSync(browserStateDir(sb), { recursive: true });
      writeFileSync(
        join(browserStateDir(sb), 'omc.json'),
        JSON.stringify({
          chromePid: bystander.pid,
          chromeStart: null,
          port: 18899,
          webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/old',
          startedAt: new Date().toISOString(),
        }),
      );

      const result = launcher(sb, ['run'], { FAKE_NPX_ID: 'nostart' });
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain(`pid ${bystander.pid}`);
      expect(`${result.stdout}${result.stderr}`).toContain(`delete ${join(browserStateDir(sb), 'omc.json')}`);
      expect(`${result.stdout}${result.stderr}`).toContain('do not stop the process');
      expect(isAlive(bystander.pid as number)).toBe(true);
      expect(existsSync(join(browserStateDir(sb), 'omc.json'))).toBe(true);
    } finally {
      bystander.kill();
    }
  }, 60_000);
});

describe('managed Chrome ownership', () => {
  it('takes a live pid for the recorded Chrome only when the recorded start identity reads back equal, on every platform', () => {
    expect(ownsPid(process.pid, undefined)).toBe(false);
    expect(ownsPid(process.pid, null)).toBe(false);
    expect(ownsPid(process.pid, 'start-identity-of-no-process')).toBe(false);
  });
});

describe('npx invocation', () => {
  it('starts npx-cli.js under the node that runs the launcher on Windows, so no shell is needed', () => {
    const execPath = join('nodejs', 'node.exe');
    const cli = join('nodejs', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    expect(resolveNpx({ platform: 'win32', execPath, exists: (path) => path === cli })).toEqual({ command: execPath, prefix: [cli] });
  });

  it('refuses on Windows when npm is not installed next to the node binary', () => {
    expect(resolveNpx({ platform: 'win32', execPath: join('nodejs', 'node.exe'), exists: () => false })).toBeNull();
  });

  it('finds npx on PATH elsewhere and reports none when PATH has no npx', () => {
    const sb = makeSandbox({ chrome: false });
    expect(resolveNpx({ env: { PATH: sb.bin }, platform: 'linux' })).toEqual({ command: join(sb.bin, 'npx'), prefix: [] });
    expect(resolveNpx({ env: { PATH: '' }, platform: 'linux' })).toBeNull();
  });
});

describe('attach endpoints', () => {
  it('carries query token authentication onto the discovered WebSocket endpoint', async () => {
    const requests: string[] = [];
    let port = 0;
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname === '/json/version' && url.searchParams.get('token') === 'abc') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/attach` }));
      } else {
        res.statusCode = 401;
        res.end();
      }
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    port = (server.address() as AddressInfo).port;
    const sb = makeSandbox({ chrome: false });
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      const expected = `ws://127.0.0.1:${port}/devtools/browser/attach?token=abc`;
      expect(await resolveAttachEndpoint(`http://127.0.0.1:${port}/?token=abc`)).toBe(expected);
      expect(await resolveAttachEndpoint(`ws://127.0.0.1:${port}/?token=abc`)).toBe(expected);
      const profile = {
        name: 'token-auth',
        mode: 'attach',
        headless: true,
        dialogPolicy: 'must_respond',
        allowedOrigins: [],
        cdpUrl: `http://127.0.0.1:${port}/?token=abc`,
      };
      const acquired = await acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb) });
      expect(acquired.wsEndpoint).toBe(expected);
      await releaseBrowser({ profile, ownerPid: process.pid });
      expect(requests).toEqual(['/json/version?token=abc', '/json/version?token=abc', '/json/version?token=abc']);
    } finally {
      process.env.HOME = savedHome;
      await closeServer(server);
    }
  });

  it('keeps query parameters supplied by the discovered WebSocket endpoint', async () => {
    let port = 0;
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      if (url.pathname === '/json/version' && url.searchParams.get('token') === 'discovery') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/attach?token=session&session=1`,
        }));
      } else {
        res.statusCode = 401;
        res.end();
      }
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    port = (server.address() as AddressInfo).port;
    try {
      expect(await resolveAttachEndpoint(`http://127.0.0.1:${port}/?token=discovery&extra=2`)).toBe(
        `ws://127.0.0.1:${port}/devtools/browser/attach?token=session&session=1&extra=2`,
      );
    } finally {
      await closeServer(server);
    }
  });

  it('resolves a bare ws root through /json/version on the same host, and keeps the root when nothing answers', async () => {
    const { server, port } = await serveVersion();
    try {
      expect(await resolveAttachEndpoint(`ws://127.0.0.1:${port}`)).toBe(`ws://127.0.0.1:${port}/devtools/browser/attach`);
    } finally {
      await closeServer(server);
    }
    const free = await findFreePort({ start: 19600, count: 100 });
    expect(await resolveAttachEndpoint(`ws://127.0.0.1:${free}`)).toBe(`ws://127.0.0.1:${free}/`);
  });

  it.runIf(NODE_22_OR_NEWER)('an attach session connects to its cdpUrl and leaves a browser recorded under its profile name running', async () => {
    const sb = makeSandbox({ chrome: true });
    const { server, port } = await serveVersion();
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      writeUserConfig(sb, { browser: { profiles: { remote: { mode: 'attach', cdpUrl: `http://127.0.0.1:${port}` } } } });
      // A running browser recorded under the same profile name. An attach session must never signal it.
      mkdirSync(browserStateDir(sb), { recursive: true });
      writeFileSync(
        join(browserStateDir(sb), 'remote.json'),
        JSON.stringify({
          chromePid: bystander.pid,
          chromeStart: startTimeOf(bystander.pid as number),
          port: 18899,
          webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/old',
          startedAt: new Date().toISOString(),
        }),
      );

      const result = await runLauncher(sb, ['run', '--profile', 'remote'], { FAKE_NPX_ID: 'attach' });
      expect(result.status, result.output).toBe(0);
      const npxArgv: string[] = JSON.parse(readFileSync(join(sb.root, 'npx-attach.json'), 'utf8'));
      expect(npxArgv).toContain(`ws://127.0.0.1:${port}/devtools/browser/attach`);
      expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(0);
      expect(isAlive(bystander.pid as number)).toBe(true);
    } finally {
      bystander.kill();
      await closeServer(server);
    }
  }, 60_000);
});

describe.runIf(NODE_22_OR_NEWER)('launcher recovery from stale state', () => {
  it('starts Chrome again when the recorded Chrome pid is gone', async () => {
    const sb = makeSandbox({ chrome: true });
    const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((resolveExit) => gone.on('exit', resolveExit));
    mkdirSync(browserStateDir(sb), { recursive: true });
    writeFileSync(
      join(browserStateDir(sb), 'omc.json'),
      JSON.stringify({
        chromePid: gone.pid,
        chromeStart: '1',
        port: 18899,
        webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/old',
        startedAt: new Date().toISOString(),
      }),
    );

    const result = await runLauncher(sb, ['run'], { FAKE_NPX_ID: 'gone' });
    expect(result.status, result.output).toBe(0);
    expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);
  }, 60_000);

  it('drops the lease of a launcher that is gone and keeps the Chrome of a live session', async () => {
    const sb = makeSandbox({ chrome: true });
    const live = startSession(sb, { FAKE_NPX_ID: 'live', FAKE_NPX_RELEASE: join(sb.root, 'release-live') });
    await waitFor(() => existsSync(join(sb.root, 'npx-live.json')));
    const chromePid = stateFile(sb).chromePid;

    const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((resolveExit) => gone.on('exit', resolveExit));
    const leases = join(browserStateDir(sb), 'omc', 'leases');
    mkdirSync(leases, { recursive: true });
    writeFileSync(
      join(leases, `${gone.pid}-${gone.pid}.json`),
      JSON.stringify({ ownerPid: gone.pid, runPid: gone.pid, createdAt: new Date().toISOString() }),
    );

    const result = await runLauncher(sb, ['run'], { FAKE_NPX_ID: 'quick' });
    expect(result.status, result.output).toBe(0);
    expect(readdirSync(leases).some((name) => name.startsWith(`${gone.pid}-`))).toBe(false);
    expect(isAlive(chromePid)).toBe(true);

    writeFileSync(join(sb.root, 'release-live'), '');
    expect(await live.done).toBe(0);
    await waitFor(() => !isAlive(chromePid));
  }, 90_000);
});

describe('dialog guard', () => {
  let http: Server;
  let wss: WebSocketServer;
  let wsUrl: string;
  let peer: WebSocket | null = null;
  let received: Array<{ id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string }> = [];

  beforeAll(async () => {
    http = createHttpServer();
    wss = new WebSocketServer({ server: http, path: '/devtools/browser/fake' });
    wss.on('connection', (socket) => {
      peer = socket;
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        received.push(message);
        if (message.method === 'Target.setAutoAttach') {
          // Chrome attaches pages only for the flattened protocol that the guard asks for; any other parameters are refused.
          const params = message.params ?? {};
          if (params.autoAttach !== true || params.waitForDebuggerOnStart !== false || params.flatten !== true || Object.keys(params).length !== 3) {
            socket.send(JSON.stringify({ id: message.id, error: { code: -32602, message: 'unsupported setAutoAttach params' } }));
            return;
          }
          socket.send(JSON.stringify({ id: message.id, result: {} }));
          socket.send(JSON.stringify({
            method: 'Target.attachedToTarget',
            params: { sessionId: 'S1', targetInfo: { type: 'page', targetId: 'T1' }, waitingForDebuggerOnStart: false },
          }));
        } else if (message.method === 'Page.enable' && message.sessionId !== 'S1') {
          // Page.enable is sent on the attached page session; a bare one names no session of this browser.
          socket.send(JSON.stringify({ id: message.id, error: { code: -32001, message: 'Session with given id not found.' } }));
        } else if (message.id !== undefined) {
          socket.send(JSON.stringify({ id: message.id, result: {} }));
        }
      });
    });
    await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', () => resolveListen()));
    const address = http.address() as { port: number };
    wsUrl = `ws://127.0.0.1:${address.port}/devtools/browser/fake`;
  });

  afterAll(async () => {
    wss.close();
    await closeServer(http);
  });

  function serverSend(message: unknown): void {
    peer?.send(JSON.stringify(message));
  }

  function timersFake() {
    const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
    const schedule = (fn: () => void, ms: number) => {
      const timer = { ms, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    };
    return { timers, schedule };
  }

  it('attaches with the flattened protocol and enables Page on the attached session', async () => {
    received = [];
    const guard = await startDialogGuard({ wsUrl, policy: 'must_respond', schedule: timersFake().schedule, WebSocketImpl: WebSocket });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));
    expect(received.find((m) => m.method === 'Target.setAutoAttach')?.params).toEqual({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    expect(received.find((m) => m.method === 'Page.enable')?.sessionId).toBe('S1');
    await guard.close();
  });

  it('must_respond rejects the dialog with accept:false after 300 s without an answer', async () => {
    received = [];
    const clock = timersFake();
    const guard = await startDialogGuard({ wsUrl, policy: 'must_respond', schedule: clock.schedule, WebSocketImpl: WebSocket });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));

    serverSend({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'alert', message: 'x', url: 'https://a.com' } });
    await waitFor(() => clock.timers.length === 1);
    expect(clock.timers[0].ms).toBe(300_000);
    expect(received.some((m) => m.method === 'Page.handleJavaScriptDialog')).toBe(false);

    clock.timers[0].fn();
    await waitFor(() => received.some((m) => m.method === 'Page.handleJavaScriptDialog'));
    const reply = received.find((m) => m.method === 'Page.handleJavaScriptDialog');
    expect(reply?.sessionId).toBe('S1');
    expect(reply?.params).toEqual({ accept: false });
    await guard.close();
  });

  it('must_respond sends nothing when the model answers first', async () => {
    received = [];
    const clock = timersFake();
    const guard = await startDialogGuard({ wsUrl, policy: 'must_respond', schedule: clock.schedule, WebSocketImpl: WebSocket });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));

    serverSend({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'confirm', message: 'y', url: 'https://a.com' } });
    await waitFor(() => clock.timers.length === 1);
    serverSend({ method: 'Page.javascriptDialogClosed', sessionId: 'S1', params: { result: true } });
    await waitFor(() => clock.timers[0].cancelled);

    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    expect(received.some((m) => m.method === 'Page.handleJavaScriptDialog')).toBe(false);
    await guard.close();
  });

  it('auto_dismiss rejects the dialog at once with accept:false and sets no timer', async () => {
    received = [];
    const clock = timersFake();
    const guard = await startDialogGuard({ wsUrl, policy: 'auto_dismiss', schedule: clock.schedule, WebSocketImpl: WebSocket });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));

    serverSend({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'confirm', message: 'w', url: 'https://a.com' } });
    await waitFor(() => received.some((m) => m.method === 'Page.handleJavaScriptDialog'));
    expect(received.find((m) => m.method === 'Page.handleJavaScriptDialog')?.params).toEqual({ accept: false });
    expect(clock.timers).toHaveLength(0);
    await guard.close();
  });

  it('auto_accept accepts the dialog at once', async () => {
    received = [];
    const clock = timersFake();
    const guard = await startDialogGuard({ wsUrl, policy: 'auto_accept', schedule: clock.schedule, WebSocketImpl: WebSocket });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));

    serverSend({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'alert', message: 'z', url: 'https://a.com' } });
    await waitFor(() => received.some((m) => m.method === 'Page.handleJavaScriptDialog'));
    expect(received.find((m) => m.method === 'Page.handleJavaScriptDialog')?.params).toEqual({ accept: true });
    expect(clock.timers).toHaveLength(0);
    await guard.close();
  });

  it('close resolves at its deadline when the peer never answers the close handshake', async () => {
    let closed = false;
    let terminated = false;
    class HangingCloseSocket {
      static CLOSED = 3;
      readyState = 0;
      private listeners = new Map<string, Array<(event?: Record<string, unknown>) => void>>();
      constructor() {
        setTimeout(() => {
          this.readyState = 1;
          this.emit('open', {});
        }, 0);
      }
      addEventListener(type: string, listener: (event?: Record<string, unknown>) => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
      }
      emit(type: string, event: Record<string, unknown>): void {
        for (const listener of this.listeners.get(type) ?? []) listener(event);
      }
      send(data: string): void {
        const message = JSON.parse(data) as { id: number; method: string };
        if (message.method === 'Target.setAutoAttach') {
          setTimeout(() => {
            this.emit('message', { data: JSON.stringify({ id: message.id, result: {} }) });
          }, 0);
        }
      }
      close(): void {
        closed = true;
      }
      terminate(): void {
        terminated = true;
      }
    }
    const guard = await startDialogGuard({
      wsUrl: 'ws://unused',
      WebSocketImpl: HangingCloseSocket,
      closeTimeoutMs: 50,
    });
    const started = Date.now();
    await guard.close();
    expect(closed).toBe(true);
    expect(terminated).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('gives up on an attach that the browser never answers, and closes the socket', async () => {
    // Opens, then ignores every message, as a proxy that drops browser-level methods does.
    let closed = false;
    class SilentSocket {
      static CLOSED = 3;
      readyState = 1;
      private listeners = new Map<string, Array<() => void>>();
      constructor() {
        setTimeout(() => this.emit('open'), 0);
      }
      addEventListener(type: string, listener: () => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
      }
      on(type: string, listener: () => void): void {
        this.addEventListener(type, listener);
      }
      send(): void {}
      close(): void {
        closed = true;
        this.readyState = 3;
      }
      private emit(type: string): void {
        for (const listener of this.listeners.get(type) ?? []) listener();
      }
    }
    await expect(
      startDialogGuard({ wsUrl: 'ws://127.0.0.1:1/devtools/browser/silent', WebSocketImpl: SilentSocket, attachTimeoutMs: 100 }),
    ).rejects.toThrow(/did not attach/);
    expect(closed).toBe(true);
  });
});

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((part) => (part.type === 'text' ? part.text ?? '' : '')).join('\n');
}

describe('browser launcher repo and install rules', () => {
  it('the multi-repo path gate passes', () => {
    const result = spawnSync(process.execPath, [join(REPO, 'scripts', 'ci', 'check-multirepo-paths.mjs')], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  }, 120_000);

  // Plugin installs ship scripts/ without node_modules. Copy the launcher and its lib modules outside the repo tree, so
  // no package resolves, and run `body` against the copied module `m`.
  function runWithoutPackages(file: string, body: string): ReturnType<typeof spawnSync> {
    const root = mkdtempSync(join(tmpdir(), 'omc-browser-plugin-'));
    cpSync(join(REPO, 'scripts', 'lib'), join(root, 'lib'), { recursive: true });
    const url = pathToFileURL(join(root, 'lib', file)).href;
    const code = `const m = await import(${JSON.stringify(url)});\n${body}`;
    return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
      timeout: 60_000,
    });
  }

  it('enable registers the server from a copy of the launcher without node_modules', () => {
    const sb = makeSandbox({ chrome: true });
    const copy = mkdtempSync(join(tmpdir(), 'omc-browser-plugin-'));
    mkdirSync(join(copy, 'scripts'));
    cpSync(join(REPO, 'scripts', 'lib'), join(copy, 'scripts', 'lib'), { recursive: true });
    copyFileSync(SCRIPT, join(copy, 'scripts', 'browser-mcp.mjs'));
    const result = spawnSync(process.execPath, [join(copy, 'scripts', 'browser-mcp.mjs'), 'enable'], {
      cwd: copy,
      env: sandboxEnv(sb),
      encoding: 'utf8',
      timeout: 60_000,
    });
    const output = `${result.stdout}${result.stderr}`;
    // Below Node.js 22 enable refuses and registers nothing; see the Node.js below 22 cases.
    expect(result.status, output).toBe(NODE_22_OR_NEWER ? 0 : 1);
    const calls: string[][] = readLines(join(sb.root, 'claude-calls.log')).map((line) => JSON.parse(line));
    const add = calls.find((call) => call[1] === 'add');
    if (!NODE_22_OR_NEWER) {
      expect(add).toBeUndefined();
      expect(output).toContain('Node.js 22');
      return;
    }
    expect(add?.slice(0, 7)).toEqual(['mcp', 'add', '--scope', 'user', 'omc-browser', '--', 'node']);
    expect(add?.[8]).toBe('run');
    expect(output).not.toContain('npm package');
  }, 60_000);

  it('the dialog guard imports without packages and names Node.js 22 when the global WebSocket is missing', () => {
    const imported = runWithoutPackages('browser-dialog-guard.mjs', '');
    expect(imported.status, `${imported.stdout}${imported.stderr}`).toBe(0);
    const result = runWithoutPackages(
      'browser-dialog-guard.mjs',
      'Object.defineProperty(globalThis, "WebSocket", { value: undefined, configurable: true });\nawait m.startDialogGuard({ wsUrl: "ws://127.0.0.1:1/devtools/browser/x" });',
    );
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('WebSocket is not available: the dialog guard needs Node.js 22 or newer');
  }, 60_000);

  it('reads a browser profile without any npm package', () => {
    const imported = runWithoutPackages('browser-profiles.mjs', '');
    expect(imported.status, `${imported.stdout}${imported.stderr}`).toBe(0);
    const result = runWithoutPackages(
      'browser-profiles.mjs',
      'const profiles = await m.loadBrowserProfiles(JSON.stringify({ browser: { profiles: { work: { headless: false } } } }));\nif (profiles.get("work")?.headless !== false) throw new Error("profile not read");',
    );
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  }, 60_000);

  it.runIf(NODE_22_OR_NEWER)('the dialog guard attaches through the global WebSocket of Node.js 22 from a copy with no node_modules', async () => {
    const server = createHttpServer();
    const wss = new WebSocketServer({ server, path: '/devtools/browser/global' });
    wss.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.method === 'Target.setAutoAttach') socket.send(JSON.stringify({ id: message.id, result: {} }));
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/devtools/browser/global`;
    const root = mkdtempSync(join(tmpdir(), 'omc-browser-plugin-'));
    cpSync(join(REPO, 'scripts', 'lib'), join(root, 'lib'), { recursive: true });
    const url = pathToFileURL(join(root, 'lib', 'browser-dialog-guard.mjs')).href;
    const code = `const m = await import(${JSON.stringify(url)});\nconst guard = await m.startDialogGuard({ wsUrl: ${JSON.stringify(wsUrl)} });\nconsole.log('attached');\nawait guard.close();`;
    const child = spawn(process.execPath, [...WEBSOCKET_EXEC_ARGS, '--input-type=module', '-e', code], { cwd: root, env: { PATH: process.env.PATH ?? '' }, stdio: 'pipe' });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    try {
      const status = await new Promise<number | null>((resolveExit) => child.on('exit', (exitCode) => resolveExit(exitCode)));
      expect(status, output).toBe(0);
      expect(output).toContain('attached');
    } finally {
      wss.close();
      await closeServer(server);
    }
  }, 60_000);

  it.runIf(NODE_22_OR_NEWER)('the dialog guard releases an unresponsive native WebSocket at its close deadline', async () => {
    const server = createHttpServer();
    const wss = new WebSocketServer({ server, path: '/devtools/browser/unresponsive' });
    const peers: WebSocket[] = [];
    wss.on('connection', (socket) => {
      peers.push(socket);
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.method === 'Target.setAutoAttach') {
          socket.send(JSON.stringify({ id: message.id, result: {} }));
          (socket as unknown as { _socket?: { pause(): void } })._socket?.pause();
        }
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/devtools/browser/unresponsive`;
    const url = pathToFileURL(join(REPO, 'scripts', 'lib', 'browser-dialog-guard.mjs')).href;
    const code = `const m = await import(${JSON.stringify(url)});\nconst guard = await m.startDialogGuard({ wsUrl: ${JSON.stringify(wsUrl)}, closeTimeoutMs: 50 });\nconsole.log('attached');\nawait guard.close();\nconsole.log('closed');`;
    const child = spawn(process.execPath, [...WEBSOCKET_EXEC_ARGS, '--input-type=module', '-e', code], { cwd: REPO, env: { PATH: process.env.PATH ?? '' }, stdio: 'pipe' });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    try {
      const status = await new Promise<number | null>((resolveExit) => child.on('exit', (code) => resolveExit(code)));
      clearTimeout(killTimer);
      expect(status, output).toBe(0);
      expect(output).toContain('attached');
      expect(output).toContain('closed');
    } finally {
      clearTimeout(killTimer);
      if (child.exitCode === null) child.kill('SIGKILL');
      for (const peer of peers) {
        (peer as unknown as { _socket?: { destroy(): void } })._socket?.destroy();
        try {
          peer.terminate();
        } catch {
          // Already closed.
        }
      }
      wss.close();
      await closeServer(server);
    }
  }, 30_000);

  it('reads an OMC config that does not mention browser without jsonc-parser', () => {
    const result = runWithoutPackages('browser-profiles.mjs', 'await m.loadBrowserProfiles("{ \\"tools\\": {} }");');
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  }, 60_000);
});

describe('browser launcher state, leases and start failures', () => {
  function managedProfile(name: string) {
    return { name, mode: 'managed', headless: true, dialogPolicy: 'must_respond', allowedOrigins: [] };
  }

  it('stops a Chrome that never opens its DevTools endpoint when the start fails', async () => {
    const sb = makeSandbox({ chrome: false });
    writeExecutable(join(sb.bin, 'silent-chrome'), `
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.env.FAKE_ROOT, 'silent-pid.txt'), String(process.pid));
setInterval(() => {}, 1000);
`);
    const env = sandboxEnv(sb, { CHROME_PATH: join(sb.bin, 'silent-chrome') });
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      await expect(
        acquireBrowser({ profile: managedProfile('silent'), ownerPid: process.pid, env, startTimeoutMs: 500 }),
      ).rejects.toThrow(/DevTools endpoint/);
    } finally {
      process.env.HOME = savedHome;
    }
    const pidFile = join(sb.root, 'silent-pid.txt');
    await waitFor(() => existsSync(pidFile));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await waitFor(() => !isAlive(pid));
  }, 60_000);

  // Both waits run at once: the first session waits for Chrome, and the second one for the lock that the first one holds.
  it.runIf(NODE_22_OR_NEWER)('two sessions wait for a Chrome that takes 31 s to open its DevTools port', async () => {
    const sb = makeSandbox({ chrome: true });
    const slow = sandboxEnv(sb, { FAKE_CHROME_BIND_DELAY_MS: '31000' });
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    const names = ['slow-a', 'slow-b'];
    try {
      const first = acquireBrowser({ profile: managedProfile(names[0]!), ownerPid: process.pid, env: slow });
      await new Promise((resolveWait) => setTimeout(resolveWait, 300));
      const second = acquireBrowser({ profile: managedProfile(names[1]!), ownerPid: process.pid, env: sandboxEnv(sb) });
      const results = await Promise.allSettled([first, second]);
      expect(results.map((result) => (result.status === 'rejected' ? String(result.reason) : 'started'))).toEqual(['started', 'started']);
    } finally {
      for (const name of names) await releaseBrowser({ profile: managedProfile(name), ownerPid: process.pid });
      process.env.HOME = savedHome;
    }
  }, 120_000);

  it('starts the browser that the profile executablePath names, not the one on CHROME_PATH', async () => {
    const sb = makeSandbox({ chrome: false });
    const marked = (name: string) => `
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.env.FAKE_ROOT, '${name}-started.txt'), String(process.pid));
setInterval(() => {}, 1000);
`;
    writeExecutable(join(sb.bin, 'env-chrome'), marked('env'));
    writeExecutable(join(sb.bin, 'profile-chrome'), marked('profile'));
    const env = sandboxEnv(sb, { CHROME_PATH: join(sb.bin, 'env-chrome') });
    const profile = { ...managedProfile('picked'), executablePath: join(sb.bin, 'profile-chrome') };
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      await expect(
        acquireBrowser({ profile, ownerPid: process.pid, env, startTimeoutMs: 500 }),
      ).rejects.toThrow(/DevTools endpoint/);
    } finally {
      process.env.HOME = savedHome;
    }
    const pidFile = join(sb.root, 'profile-started.txt');
    await waitFor(() => existsSync(pidFile));
    expect(existsSync(join(sb.root, 'env-started.txt'))).toBe(false);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await waitFor(() => !isAlive(pid));
  }, 60_000);

  it('records a starting Chrome before its endpoint answers, so the next session stops it after a SIGKILL', async () => {
    const sb = makeSandbox({ chrome: true });
    writeExecutable(join(sb.bin, 'silent-chrome'), `
setInterval(() => {}, 1000);
`);
    const profile = managedProfile('orphan');
    const session = pathToFileURL(join(REPO, 'scripts', 'lib', 'browser-session.mjs')).href;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
const { acquireBrowser } = await import(${JSON.stringify(session)});
await acquireBrowser({ profile: ${JSON.stringify(profile)}, ownerPid: process.pid, env: process.env, startTimeoutMs: 60000 });
`], { env: sandboxEnv(sb, { CHROME_PATH: join(sb.bin, 'silent-chrome') }), stdio: 'ignore' });
    const saved: Record<string, string | undefined> = { HOME: process.env.HOME, OMC_STATE_DIR: process.env.OMC_STATE_DIR };
    process.env.HOME = sb.home;
    process.env.OMC_STATE_DIR = sb.state;
    try {
      await waitFor(() => existsSync(join(browserStateDir(sb), 'orphan.json')));
      const orphanPid = stateFile(sb, 'orphan').chromePid;
      holder.kill('SIGKILL');
      await waitFor(() => holder.exitCode !== null || holder.signalCode !== null);
      expect(isAlive(orphanPid)).toBe(true);

      const started = await acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb), startTimeoutMs: 10_000 });
      try {
        expect(isAlive(orphanPid)).toBe(false);
        expect(stateFile(sb, 'orphan').chromePid).not.toBe(orphanPid);
        expect(started.wsEndpoint).toMatch(/^ws:\/\//);
      } finally {
        await releaseBrowser({ profile, ownerPid: process.pid });
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
    }
  }, 90_000);

  it('stops a newly started Chrome when saving its state fails', async () => {
    const sb = makeSandbox({ chrome: true });
    const stateRoot = browserStateDir(sb);
    mkdirSync(join(stateRoot, 'statefail.json'), { recursive: true });
    writeFileSync(join(stateRoot, 'statefail.json', 'hold'), 'x');
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    // The stopped Chrome's pid is read from the signals the launcher sends: a Chrome stopped before it starts writes no pid
    // file. The spy passes every call through.
    const kill = vi.spyOn(process, 'kill');
    let signalled: number[] = [];
    try {
      await expect(
        acquireBrowser({ profile: managedProfile('statefail'), ownerPid: process.pid, env: sandboxEnv(sb), lockTimeoutMs: 3_000 }),
      ).rejects.toThrow();
    } finally {
      process.env.HOME = savedHome;
      signalled = kill.mock.calls.filter(([, signal]) => signal === 'SIGTERM' || signal === 'SIGKILL').map(([pid]) => pid);
      kill.mockRestore();
    }
    expect(signalled.length).toBeGreaterThan(0);
    expect(signalled.filter((pid) => isAlive(pid))).toEqual([]);
    expect(readdirSync(stateRoot).filter((name) => name.startsWith('statefail.json.') && name.endsWith('.tmp'))).toEqual([]);
  }, 60_000);

  it('reuses a recorded Chrome whose record has no endpoint, and records the endpoint that answers', async () => {
    const sb = makeSandbox({ chrome: true });
    const profile = managedProfile('nullurl');
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      const first = await acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb), lockTimeoutMs: 3_000 });
      // A launcher killed while the endpoint was awaited leaves its record without an endpoint.
      writeFileSync(join(browserStateDir(sb), 'nullurl.json'), JSON.stringify({ ...stateFile(sb, 'nullurl'), webSocketDebuggerUrl: null }));
      const again = await acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb), lockTimeoutMs: 3_000 });
      expect(again.chromePid).toBe(first.chromePid);
      expect(again.wsEndpoint).toBe(first.wsEndpoint);
      expect(stateFile(sb, 'nullurl').webSocketDebuggerUrl).toBe(first.wsEndpoint);
      expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);
    } finally {
      await releaseBrowser({ profile, ownerPid: process.pid });
      process.env.HOME = savedHome;
    }
  }, 60_000);

  it('stops a newly started Chrome and removes its state when saving the lease fails', async () => {
    const sb = makeSandbox({ chrome: true });
    const stateRoot = browserStateDir(sb);
    mkdirSync(stateRoot, { recursive: true });
    writeFileSync(join(stateRoot, 'leasefail'), 'blocks the leases directory');
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      await expect(
        acquireBrowser({ profile: managedProfile('leasefail'), ownerPid: process.pid, env: sandboxEnv(sb), lockTimeoutMs: 3_000 }),
      ).rejects.toThrow();
    } finally {
      process.env.HOME = savedHome;
    }
    const pid = Number(readFileSync(join(sb.root, 'chrome-pid.txt'), 'utf8'));
    expect(isAlive(pid)).toBe(false);
    expect(existsSync(join(stateRoot, 'leasefail.json'))).toBe(false);
  }, 60_000);

  it('does not stop a previously shared Chrome when saving a new lease fails', async () => {
    const sb = makeSandbox({ chrome: true });
    const profile = managedProfile('shared');
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    let pid = 0;
    try {
      const first = await acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb), lockTimeoutMs: 3_000 });
      pid = Number(first.chromePid);
      const stateRoot = browserStateDir(sb);
      rmSync(join(stateRoot, 'shared'), { recursive: true, force: true });
      writeFileSync(join(stateRoot, 'shared'), 'blocks the leases directory');
      await expect(
        acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb), lockTimeoutMs: 3_000 }),
      ).rejects.toThrow();
      expect(isAlive(pid)).toBe(true);
    } finally {
      process.env.HOME = savedHome;
      if (pid > 0) process.kill(pid, 'SIGTERM');
    }
    if (pid > 0) await waitFor(() => !isAlive(pid), 5_000);
  }, 60_000);

  it('does not stop a Chrome that other live sessions use when its endpoint does not answer', async () => {
    const sb = makeSandbox({ chrome: false });
    const victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const stateDir = join(sb.home, '.omc', 'browser', '.state');
    mkdirSync(join(stateDir, 'quiet2', 'leases'), { recursive: true });
    writeFileSync(join(stateDir, 'quiet2.json'), JSON.stringify({
      chromePid: victim.pid,
      chromeStart: startTimeOf(victim.pid as number),
      port: 1,
      webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/x',
      startedAt: new Date().toISOString(),
    }));
    writeFileSync(join(stateDir, 'quiet2', 'leases', `${other.pid}-1.json`), JSON.stringify({
      ownerPid: other.pid,
      runPid: other.pid,
      createdAt: new Date().toISOString(),
    }));
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      await expect(
        acquireBrowser({ profile: managedProfile('quiet2'), ownerPid: process.pid, env: sandboxEnv(sb) }),
      ).rejects.toThrow(/in use/);
      expect(isAlive(victim.pid as number)).toBe(true);
    } finally {
      process.env.HOME = savedHome;
      victim.kill();
      other.kill();
    }
  }, 60_000);

  it('clears a lock whose owner file was never written once it is stale', async () => {
    const sb = makeSandbox({ chrome: false });
    const lockDir = join(sb.home, '.omc', 'browser', '.state', 'lockprof.lock');
    mkdirSync(lockDir, { recursive: true });
    const past = new Date(Date.now() - 120_000);
    utimesSync(lockDir, past, past);
    const profile = {
      name: 'lockprof',
      mode: 'attach',
      headless: true,
      dialogPolicy: 'must_respond',
      allowedOrigins: [],
      cdpUrl: 'ws://127.0.0.1:9/devtools/browser/x',
    };
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      const acquired = await acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb) });
      expect(acquired.wsEndpoint).toBe('ws://127.0.0.1:9/devtools/browser/x');
    } finally {
      process.env.HOME = savedHome;
    }
  }, 60_000);

  function attachProfile(name: string) {
    return {
      name,
      mode: 'attach',
      headless: true,
      dialogPolicy: 'must_respond',
      allowedOrigins: [],
      cdpUrl: 'ws://127.0.0.1:9/devtools/browser/x',
    };
  }

  it('takes over a profile lock whose owner pid is alive under another start time', async () => {
    const sb = makeSandbox({ chrome: false });
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const lockDir = join(sb.home, '.omc', 'browser', '.state', 'bystander.lock');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, 'owner'), `${bystander.pid} not-its-start-time`);
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      const acquired = await acquireBrowser({
        profile: attachProfile('bystander'),
        ownerPid: process.pid,
        env: sandboxEnv(sb),
        lockTimeoutMs: 5_000,
      });
      expect(acquired.wsEndpoint).toBe('ws://127.0.0.1:9/devtools/browser/x');
    } finally {
      process.env.HOME = savedHome;
      bystander.kill();
    }
  }, 60_000);

  it('does not take a profile lock from a live owner with the same start time, and fails at its timeout', async () => {
    const sb = makeSandbox({ chrome: false });
    const lockDir = join(sb.home, '.omc', 'browser', '.state', 'held.lock');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, 'owner'), `${process.pid} ${startTimeOf(process.pid) ?? ''}`);
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      await expect(
        acquireBrowser({ profile: attachProfile('held'), ownerPid: process.pid, env: sandboxEnv(sb), lockTimeoutMs: 300 }),
      ).rejects.toThrow(/browser profile lock is held/);
      expect(existsSync(lockDir)).toBe(true);
    } finally {
      process.env.HOME = savedHome;
    }
  }, 60_000);

  it('starts a managed profile named ports without waiting on its own profile lock', async () => {
    const sb = makeSandbox({ chrome: true });
    const profile = managedProfile('ports');
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      const acquired = await acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb), lockTimeoutMs: 3_000 });
      expect(acquired.wsEndpoint).toMatch(/\/devtools\/browser\/fake$/);
      await releaseBrowser({ profile, ownerPid: process.pid });
    } finally {
      process.env.HOME = savedHome;
    }
  }, 60_000);

  it('stops an unresponsive recorded Chrome that no live lease uses, and replaces it', async () => {
    const sb = makeSandbox({ chrome: true });
    const victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const stateDir = join(sb.home, '.omc', 'browser', '.state');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'quiet3.json'), JSON.stringify({
      chromePid: victim.pid,
      chromeStart: startTimeOf(victim.pid as number),
      port: 1,
      webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/x',
      startedAt: new Date().toISOString(),
    }));
    const profile = managedProfile('quiet3');
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      const acquired = await acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb) });
      expect(acquired.wsEndpoint).toMatch(/\/devtools\/browser\/fake$/);
      expect(isAlive(victim.pid as number)).toBe(false);
      expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);
      await releaseBrowser({ profile, ownerPid: process.pid });
    } finally {
      process.env.HOME = savedHome;
      victim.kill();
    }
  }, 60_000);

  it('a replaced Chrome starts only after the old one has exited, even when it ignores SIGTERM', async () => {
    const sb = makeSandbox({ chrome: true });
    // Ignores SIGTERM: only the SIGKILL that follows the wait stops it, so a start that does not wait sees it alive.
    const victim = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
    const stateDir = join(sb.home, '.omc', 'browser', '.state');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'stuck.json'), JSON.stringify({
      chromePid: victim.pid,
      chromeStart: startTimeOf(victim.pid as number),
      port: 1,
      webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/x',
      startedAt: new Date().toISOString(),
    }));
    const profile = managedProfile('stuck');
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      const acquired = await acquireBrowser({
        profile,
        ownerPid: process.pid,
        env: sandboxEnv(sb, { VICTIM_PID: String(victim.pid) }),
      });
      expect(acquired.wsEndpoint).toMatch(/\/devtools\/browser\/fake$/);
      expect(readFileSync(join(sb.root, 'victim-alive-at-start.txt'), 'utf8')).toBe('dead');
      expect(isAlive(victim.pid as number)).toBe(false);
      await releaseBrowser({ profile, ownerPid: process.pid });
    } finally {
      process.env.HOME = savedHome;
      victim.kill('SIGKILL');
    }
  }, 60_000);

  it('names the signal when Chrome dies during its start, instead of waiting out the endpoint timeout', async () => {
    const sb = makeSandbox({ chrome: true });
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    const started = Date.now();
    try {
      await expect(
        acquireBrowser({
          profile: managedProfile('crash'),
          ownerPid: process.pid,
          env: sandboxEnv(sb, { FAKE_CHROME_MODE: 'sigkill' }),
          startTimeoutMs: 15_000,
        }),
      ).rejects.toThrow(/killed by SIGKILL/);
    } finally {
      process.env.HOME = savedHome;
    }
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it('a second profile that starts while the first Chrome is still binding takes a different port', async () => {
    const sb = makeSandbox({ chrome: true });
    // The first Chrome binds its port one second after it starts. The second start comes 300 ms later, while that port is
    // still free: only the shared ports lock makes it wait for the first Chrome to answer before it picks a port.
    const env = sandboxEnv(sb, { FAKE_CHROME_BIND_DELAY_MS: '1000' });
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      const first = acquireBrowser({ profile: managedProfile('pa'), ownerPid: process.pid, env, lockTimeoutMs: 20_000 });
      await new Promise((resolveWait) => setTimeout(resolveWait, 300));
      const second = acquireBrowser({ profile: managedProfile('pb'), ownerPid: process.pid, env, lockTimeoutMs: 20_000 });
      const [firstBrowser, secondBrowser] = await Promise.all([first, second]);
      const portOf = (endpoint: string) => new URL(endpoint.replace(/^ws/, 'http')).port;
      expect(portOf(firstBrowser.wsEndpoint)).not.toBe(portOf(secondBrowser.wsEndpoint));
      await releaseBrowser({ profile: managedProfile('pa'), ownerPid: process.pid });
      await releaseBrowser({ profile: managedProfile('pb'), ownerPid: process.pid });
    } finally {
      process.env.HOME = savedHome;
    }
  }, 60_000);

  it('refuses a cdpUrl with Basic-auth userinfo before contacting the endpoint', async () => {
    const sb = makeSandbox({ chrome: false });
    let requests = 0;
    const server = createHttpServer((req, res) => {
      requests += 1;
      res.statusCode = 401;
      res.end();
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const port = (server.address() as AddressInfo).port;
    const profile = { ...attachProfile('auth'), cdpUrl: `http://bob:s3cret@127.0.0.1:${port}/?token=abc` };
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    try {
      await expect(acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb) })).rejects.toThrow(/userinfo/);
      expect(requests).toBe(0);
    } finally {
      process.env.HOME = savedHome;
      await closeServer(server);
    }
  }, 60_000);

  it('a rejected cdpUrl with userinfo names neither the password nor the token', async () => {
    const sb = makeSandbox({ chrome: false });
    const profile = { ...attachProfile('authfail'), cdpUrl: 'http://bob:s3cret@127.0.0.1:1/?token=abc' };
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    let message = '';
    try {
      await acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb) }).catch((error: Error) => {
        message = error.message;
      });
    } finally {
      process.env.HOME = savedHome;
    }
    expect(message).toMatch(/userinfo/);
    expect(message).not.toContain('s3cret');
    expect(message).not.toContain('token=abc');
  }, 60_000);

  it('clearStaleLock puts back a lock that another waiter created after the stale judgement', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-browser-lock-'));
    const lockPath = join(root, 'x.lock');
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, 'owner'), '222 fresh');
    clearStaleLock(lockPath, '111 old');
    expect(readFileSync(join(lockPath, 'owner'), 'utf8')).toBe('222 fresh');
    expect(readdirSync(root)).toEqual(['x.lock']);
  });

  it('clearStaleLock keeps a fresh lock that has no owner file yet', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-browser-lock-'));
    const lockPath = join(root, 'y.lock');
    mkdirSync(lockPath);
    clearStaleLock(lockPath, '');
    expect(existsSync(lockPath)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('lock acquisition fails at its deadline when a stale lock cannot be removed', async () => {
    const sb = makeSandbox({ chrome: false });
    const stateRoot = browserStateDir(sb);
    mkdirSync(stateRoot, { recursive: true });
    const lockPath = join(stateRoot, 'p.lock');
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, 'owner'), '999999 dead-owner');
    chmodSync(stateRoot, 0o555);
    const savedHome = process.env.HOME;
    process.env.HOME = sb.home;
    const started = Date.now();
    try {
      await expect(
        acquireBrowser({ profile: { ...attachProfile('p'), cdpUrl: 'http://127.0.0.1:1' }, ownerPid: process.pid, env: sandboxEnv(sb), lockTimeoutMs: 50 }),
      ).rejects.toThrow(/browser profile lock is held/);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      process.env.HOME = savedHome;
      chmodSync(stateRoot, 0o755);
      rmSync(lockPath, { recursive: true, force: true });
    }
  }, 60_000);

  it('clearStaleLock removes a stale lock whose owner is the one it judged', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-browser-lock-'));
    const lockPath = join(root, 'z.lock');
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, 'owner'), '111 old');
    clearStaleLock(lockPath, '111 old');
    expect(existsSync(lockPath)).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  it('clearStaleLock waits when another live reaper holds the eviction lock', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-browser-lock-'));
    const lockPath = join(root, 'live-reap.lock');
    const reapPath = `${lockPath}.reap`;
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, 'owner'), '999999 dead');
    mkdirSync(reapPath);
    writeFileSync(join(reapPath, 'owner'), `${process.pid} ${startTimeOf(process.pid) ?? ''}`);
    expect(clearStaleLock(lockPath, '999999 dead')).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
    expect(existsSync(join(lockPath, 'owner'))).toBe(true);
    expect(existsSync(reapPath)).toBe(true);
  });

  it('clearStaleLock recovers a stale eviction lock left by a dead reaper', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-browser-lock-'));
    const lockPath = join(root, 'dead-reap.lock');
    const reapPath = `${lockPath}.reap`;
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, 'owner'), '999999 dead');
    mkdirSync(reapPath);
    writeFileSync(join(reapPath, 'owner'), '999998 dead');
    expect(clearStaleLock(lockPath, '999999 dead')).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(reapPath)).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });
});

// The launcher's Node.js version check, injected through main()'s nodeVersion option. Nothing starts when it refuses.
describe('browser launcher on Node.js below 22', () => {
  // Runs `body` with console.error captured; returns its result and the captured text.
  async function capturingErrors<T>(body: () => Promise<T>): Promise<{ result: T; errors: string }> {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    try {
      return { result: await body(), errors: lines.join('\n') };
    } finally {
      spy.mockRestore();
    }
  }

  it('nodeProblem names Node.js 22 for 20 and 21 and passes 22 and later', () => {
    expect(nodeProblem('20.11.0')).toContain('Node.js 22');
    expect(nodeProblem('21.7.3')).toContain('Node.js 22');
    expect(nodeProblem('22.0.0')).toBeNull();
    expect(nodeProblem('24.1.0')).toBeNull();
  });

  it('enable refuses and registers no server', async () => {
    const sb = makeSandbox({ chrome: true });
    const { result, errors } = await capturingErrors(() =>
      launcherMain(['enable'], { env: sandboxEnv(sb), cwd: sb.root, nodeVersion: '20.11.0' }));
    expect(result).toBe(1);
    expect(errors).toContain('Node.js 22');
    expect(readLines(join(sb.root, 'claude-calls.log'))).toHaveLength(0);
  });

  it('run refuses before it starts Chrome or npx', async () => {
    const sb = makeSandbox({ chrome: true });
    const { result, errors } = await capturingErrors(() =>
      launcherMain(['run'], { env: sandboxEnv(sb), cwd: sb.root, nodeVersion: '20.11.0' }));
    expect(result).toBe(1);
    expect(errors).toContain('Node.js 22');
    expect(existsSync(join(sb.root, 'chrome-starts.log'))).toBe(false);
    expect(readdirSync(sb.root).some((name) => name.startsWith('npx-'))).toBe(false);
  });

  it('doctor reports the Node.js version as a failure', async () => {
    const sb = makeSandbox({ chrome: true });
    const lines: string[] = [];
    const code = await launcherMain(['doctor'], {
      env: sandboxEnv(sb),
      cwd: sb.root,
      nodeVersion: '20.11.0',
      out: (line: string) => lines.push(line),
    });
    expect(code).toBe(1);
    expect(lines.some((line) => line.startsWith('fail node:') && line.includes('Node.js 22'))).toBe(true);
  });

  it('disable still runs, so a server registered before the upgrade can be removed', async () => {
    const sb = makeSandbox({ chrome: true });
    seedEntry(sb, { type: 'stdio', command: 'node', args: ['/old-plugin/scripts/browser-mcp.mjs', 'run'], env: {} });
    const code = await launcherMain(['disable'], { env: sandboxEnv(sb), cwd: sb.root, nodeVersion: '20.11.0' });
    expect(code).toBe(0);
    expect(readLines(join(sb.root, 'claude-calls.log'))).toEqual([JSON.stringify(['mcp', 'remove', '--scope', 'user', 'omc-browser'])]);
    expect(userEntry(sb)).toBeUndefined();
  });
});

// enable reads the entry claude keeps and replaces it. These run in process with Node.js 22 declared, so they hold on any runner.
describe('enable replaces the registered entry safely', () => {
  const OLD_SCRIPT = '/old-plugin/scripts/browser-mcp.mjs';
  const REMOVE = ['mcp', 'remove', '--scope', 'user', 'omc-browser'];
  const addOf = (script: string, run: string[]) => ['mcp', 'add', '--scope', 'user', 'omc-browser', '--', 'node', script, ...run];

  function enableIn(sb: Sandbox, args: string[], extra: Record<string, string> = {}): Promise<number> {
    return launcherMain(args, { env: sandboxEnv(sb, extra), cwd: sb.root, nodeVersion: '22.0.0', platform: 'linux', out: () => {} });
  }

  function callsOf(sb: Sandbox): string[][] {
    return readLines(join(sb.root, 'claude-calls.log')).map((line) => JSON.parse(line));
  }

  // Runs `body` with console.error captured: the launcher reports a failed enable there.
  async function captureErrors<T>(body: () => Promise<T>): Promise<{ result: T; errors: string }> {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    try {
      return { result: await body(), errors: lines.join('\n') };
    } finally {
      spy.mockRestore();
    }
  }

  it('a repeated enable keeps the profile the user named', async () => {
    const sb = makeSandbox({ chrome: true });
    expect(await enableIn(sb, ['enable', '--profile', 'work'])).toBe(0);
    expect(await enableIn(sb, ['enable'])).toBe(0);
    expect(userEntry(sb)).toMatchObject({ args: [SCRIPT, 'run', '--profile', 'work'] });
    expect(callsOf(sb)).toEqual([
      addOf(SCRIPT, ['run', '--profile', 'work']),
      REMOVE,
      addOf(SCRIPT, ['run', '--profile', 'work']),
    ]);
  });

  it('a failing add brings the previous entry back with its command and args', async () => {
    const sb = makeSandbox({ chrome: true });
    const previous = { type: 'stdio', command: 'node', args: [OLD_SCRIPT, 'run', '--profile', 'work'], env: {} };
    seedEntry(sb, previous);
    const { result, errors } = await captureErrors(() => enableIn(sb, ['enable'], { FAKE_CLAUDE_FAIL_ADD: 'first' }));
    expect(result).toBe(1);
    expect(errors).toContain('registered again');
    expect(userEntry(sb)).toEqual(previous);
    expect(callsOf(sb)).toEqual([
      REMOVE,
      addOf(SCRIPT, ['run', '--profile', 'work']),
      addOf(OLD_SCRIPT, ['run', '--profile', 'work']),
    ]);
  });

  it('when the add and the restore both fail, the message gives the command that restores the entry', async () => {
    const sb = makeSandbox({ chrome: true });
    const previousScript = '/old plugin/scripts/browser-mcp.mjs';
    seedEntry(sb, { type: 'stdio', command: 'node', args: [previousScript, 'run'], env: {} });
    const { result, errors } = await captureErrors(() => enableIn(sb, ['enable'], { FAKE_CLAUDE_FAIL_ADD: 'all' }));
    expect(result).toBe(1);
    expect(errors).toContain(`claude mcp add --scope user omc-browser -- node '${previousScript}' run`);
    expect(userEntry(sb)).toBeUndefined();
  });

  it('a failing add with no earlier entry reports the failure and adds nothing', async () => {
    const sb = makeSandbox({ chrome: true });
    expect(await enableIn(sb, ['enable'], { FAKE_CLAUDE_FAIL_ADD: 'all' })).toBe(1);
    expect(userEntry(sb)).toBeUndefined();
    expect(callsOf(sb)).toEqual([addOf(SCRIPT, ['run'])]);
  });

  it('an entry with environment variables is refused, and nothing is removed or printed', async () => {
    const sb = makeSandbox({ chrome: true });
    const earlier = { type: 'stdio', command: 'node', args: [SCRIPT, 'run'], env: { OMC_TEST_TOKEN: 'value-not-printed' } };
    seedEntry(sb, earlier);
    const error = await enableIn(sb, ['enable']).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/environment variables/);
    expect((error as Error).message).not.toContain('value-not-printed');
    expect(callsOf(sb)).toEqual([]);
    expect(userEntry(sb)).toEqual(earlier);
  });

  it('with no claude on PATH enable refuses and changes nothing, with or without an earlier entry', async () => {
    const sb = makeSandbox({ chrome: true });
    const noClaude = join(sb.root, 'no-claude');
    mkdirSync(noClaude);
    const earlier = { type: 'stdio', command: 'node', args: [SCRIPT, 'run'], env: {} };
    seedEntry(sb, earlier);
    await expect(enableIn(sb, ['enable'], { PATH: noClaude })).rejects.toThrow(/cannot run claude/);
    expect(userEntry(sb)).toEqual(earlier);
    rmSync(join(sb.root, 'claude', '.claude.json'));
    await expect(enableIn(sb, ['enable'], { PATH: noClaude })).rejects.toThrow(/cannot run claude/);
    expect(userEntry(sb)).toBeUndefined();
  });

  it('below Node.js 22 enable refuses before it reads or changes the entry', async () => {
    const sb = makeSandbox({ chrome: true });
    const earlier = { type: 'stdio', command: 'node', args: [SCRIPT, 'run'], env: {} };
    seedEntry(sb, earlier);
    const { result } = await captureErrors(() => launcherMain(['enable'], {
      env: sandboxEnv(sb), cwd: sb.root, nodeVersion: '20.11.0', out: () => {},
    }));
    expect(result).toBe(1);
    expect(userEntry(sb)).toEqual(earlier);
    expect(callsOf(sb)).toEqual([]);
  });
});

describe('ws is a development dependency only', () => {
  it('package.json lists ws under devDependencies, because only the tests import it', () => {
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
    expect(pkg.dependencies?.ws).toBeUndefined();
    expect(pkg.devDependencies.ws).toBeDefined();
  });
});

describe('claude CLI invocation', () => {
  it('runs claude directly off Windows', () => {
    expect(claudeInvocation(['mcp', 'remove'], 'linux')).toEqual({ file: 'claude', args: ['mcp', 'remove'], shell: false });
  });

  it('starts claude.cmd through a shell on Windows and quotes a script path with spaces', () => {
    const script = 'C:\\Program Files\\OMC\\scripts\\browser-mcp.mjs';
    expect(claudeInvocation(['mcp', 'add', '--', 'node', script, 'run'], 'win32')).toEqual({
      file: `claude mcp add -- node "${script}" run`,
      args: [],
      shell: true,
    });
  });

  it('refuses an argument that cmd.exe would expand', () => {
    expect(() => claudeInvocation(['mcp', 'add', 'a%PATH%b'], 'win32')).toThrow(/cmd\.exe/);
  });

  it('passes a bang through cmd.exe unchanged, as cmd.exe does with delayed expansion off', () => {
    expect(claudeInvocation(['mcp', 'add', 'a!b'], 'win32')).toEqual({ file: 'claude mcp add a!b', args: [], shell: true });
  });

  it('enable refuses an argument cmd.exe cannot pass before it removes the registered entry', async () => {
    const sb = makeSandbox({ chrome: true });
    const earlier = { type: 'stdio', command: 'node', args: [SCRIPT, 'run'], env: {} };
    seedEntry(sb, earlier);
    await expect(launcherMain(['enable', '--profile', 'a%b'], {
      env: sandboxEnv(sb), cwd: sb.root, nodeVersion: '22.0.0', platform: 'win32', out: () => {},
    })).rejects.toThrow(/cmd\.exe/);
    expect(readLines(join(sb.root, 'claude-calls.log'))).toEqual([]);
    expect(userEntry(sb)).toEqual(earlier);
  });

  it('enable runs remove and add through the shell on Windows and registers the server', async () => {
    const sb = makeSandbox({ chrome: true });
    seedEntry(sb, { type: 'stdio', command: 'node', args: [SCRIPT, 'run'], env: {} });
    const status = await launcherMain(['enable'], {
      env: sandboxEnv(sb), cwd: sb.root, nodeVersion: '22.0.0', platform: 'win32', out: () => {},
    });
    expect(status).toBe(0);
    const calls: string[][] = readLines(join(sb.root, 'claude-calls.log')).map((line) => JSON.parse(line));
    expect(calls.map((call) => call.slice(0, 2))).toEqual([['mcp', 'remove'], ['mcp', 'add']]);
    expect(userEntry(sb)).toMatchObject({ command: 'node', args: [SCRIPT, 'run'] });
  });
});

describe('driver field and MCP server argv', () => {
  it('defaults to the native driver, and to playwright when a profile sets allowedOrigins or storageState', async () => {
    const profiles = await loadBrowserProfiles(JSON.stringify({
      browser: { profiles: {
        plain: {},
        origins: { allowedOrigins: ['https://a.com'] },
        state: { storageState: '/state/s.json' },
        emptyOrigins: { allowedOrigins: [] },
      } },
    }));
    expect(profiles.get('plain')?.driver).toBe('native');
    expect(profiles.get('origins')?.driver).toBe('playwright');
    expect(profiles.get('state')?.driver).toBe('playwright');
    expect(profiles.get('emptyOrigins')?.driver).toBe('native');
  });

  it('keeps an explicit driver, and refuses native together with allowedOrigins or storageState', async () => {
    const profiles = await loadBrowserProfiles(JSON.stringify({ browser: { profiles: { forced: { driver: 'playwright' } } } }));
    expect(profiles.get('forced')?.driver).toBe('playwright');
    await expect(loadBrowserProfiles(JSON.stringify({ browser: { profiles: { x: { driver: 'native', allowedOrigins: ['https://a.com'] } } } })))
      .rejects.toThrow(/allowedOrigins requires driver "playwright"/);
    await expect(loadBrowserProfiles(JSON.stringify({ browser: { profiles: { x: { driver: 'native', storageState: '/s.json' } } } })))
      .rejects.toThrow(/storageState requires driver "playwright"/);
  });

  it('rejects a driver that is neither native nor playwright', async () => {
    await expect(loadBrowserProfiles(JSON.stringify({ browser: { profiles: { x: { driver: 'selenium' } } } })))
      .rejects.toThrow(/driver must be "native" or "playwright"/);
  });

  it('lets the project file set the driver', async () => {
    const profiles = await loadBrowserProfiles(JSON.stringify({ browser: { profiles: { x: { driver: 'playwright' } } } }), 'project');
    expect(profiles.get('x')?.driver).toBe('playwright');
  });

  it('allows executablePath for a native firefox profile, and refuses it for a playwright one', async () => {
    const native = await loadBrowserProfiles(JSON.stringify({ browser: { profiles: { ff: { browser: 'firefox', executablePath: '/opt/ff/firefox' } } } }));
    expect(native.get('ff')).toMatchObject({ driver: 'native', executablePath: '/opt/ff/firefox' });
    await expect(loadBrowserProfiles(JSON.stringify({ browser: { profiles: { ff: { browser: 'firefox', driver: 'playwright', executablePath: '/opt/ff/firefox' } } } })))
      .rejects.toThrow(/executablePath is not allowed with browser "firefox" and driver "playwright"/);
  });

  it('builds the argv of each server: chrome-devtools-mcp, @mozilla/firefox-mcp, or Playwright MCP', () => {
    const ws = 'ws://127.0.0.1:18801/devtools/browser/abc';
    expect(buildMcpArgs({ profile: { name: 'omc', browser: 'chrome', driver: 'native' }, wsEndpoint: ws })).toEqual([
      '-y',
      `chrome-devtools-mcp@${CHROME_DEVTOOLS_MCP_VERSION}`,
      '--wsEndpoint',
      ws,
      '--no-usage-statistics',
      '--no-performance-crux',
    ]);
    expect(buildMcpArgs({ profile: { name: 'ff', browser: 'firefox', driver: 'native', headless: true }, marionettePort: 2828 })).toEqual([
      '-y',
      `@mozilla/firefox-mcp@${FIREFOX_MCP_VERSION}`,
      '--connect-existing',
      '--marionette-port',
      '2828',
      '--tools',
      'pages,snapshot,input,screenshot,downloads,print,script,utilities,management,screencast',
    ]);
    const playwright = { name: 'omc', browser: 'chrome', driver: 'playwright', headless: true, allowedOrigins: [] };
    expect(buildMcpArgs({ profile: playwright, wsEndpoint: ws })).toEqual(buildPlaywrightArgs({ profile: playwright, wsEndpoint: ws }));
  });
});

// Firefox native: every session of a profile reaches one Firefox hub, which gives each session a Marionette port of its own. The hub
// is the bundle built here, with a 300 ms idle time, so it leaves as soon as the last session ends. The fake npx records the argv
// and the geckodriver cache folder of each session.
describe.runIf(NODE_22_OR_NEWER && process.platform !== 'win32')('native firefox hub sessions', () => {
  const FF = { browser: { profiles: { ff: { browser: 'firefox', headless: true } } } };
  let bundleDir = '';
  let hubEnv: Record<string, string> = {};

  beforeAll(() => {
    bundleDir = mkdtempSync(join(tmpdir(), 'omc-firefox-hub-bundle-'));
    const bundle = join(bundleDir, 'firefox-hub.cjs');
    const built = spawnSync(process.execPath, [join(REPO, 'scripts', 'build-firefox-hub.mjs'), bundle], { cwd: REPO, encoding: 'utf8' });
    if (built.status !== 0) throw new Error(`build failed: ${built.stderr}`);
    hubEnv = { OMC_FIREFOX_HUB_SCRIPT: bundle, OMC_FIREFOX_HUB_IDLE_MS: '300' };
  }, 60_000);

  afterAll(() => {
    rmSync(bundleDir, { recursive: true, force: true });
  });

  const ffDir = (sb: Sandbox): string => join(sb.home, '.omc', 'browser', 'ff');
  const hubStateOf = (sb: Sandbox): string => join(browserStateDir(sb), 'ff.firefox.json');
  const argvOf = (sb: Sandbox, id: string): string[] => JSON.parse(readFileSync(join(sb.root, `npx-${id}.json`), 'utf8'));

  // Whether something accepts connections on a loopback port.
  function accepts(port: number): Promise<boolean> {
    return new Promise((resolveAccept) => {
      const socket = connectNet(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolveAccept(true);
      });
      socket.once('error', () => resolveAccept(false));
    });
  }

  // A session that stays until its release file appears. The fake npx records its argv under the id.
  function holdSession(sb: Sandbox, id: string) {
    return startSession(sb, { ...hubEnv, OMC_BROWSER_PROFILE: 'ff', FAKE_NPX_ID: id, FAKE_NPX_RELEASE: join(sb.root, `release-${id}`) });
  }

  async function releaseSession(sb: Sandbox, session: { done: Promise<number | null> }, id: string): Promise<void> {
    writeFileSync(join(sb.root, `release-${id}`), '');
    await session.done;
  }

  it('starts one hub for two sessions of a profile, gives each session its own Marionette port, and keeps no copy folder', async () => {
    const sb = makeSandbox({ chrome: false });
    writeUserConfig(sb, FF);
    const first = holdSession(sb, 'hub1');
    await waitFor(() => existsSync(join(sb.root, 'npx-hub1.json')));
    const second = holdSession(sb, 'hub2');
    await waitFor(() => existsSync(join(sb.root, 'npx-hub2.json')));
    const portOf = (id: string) => Number(argValue(argvOf(sb, id), '--marionette-port'));
    expect(portOf('hub1')).not.toBe(portOf('hub2'));
    expect(await accepts(portOf('hub1'))).toBe(true);
    expect(await accepts(portOf('hub2'))).toBe(true);
    const { pid } = JSON.parse(readFileSync(hubStateOf(sb), 'utf8'));
    expect(isAlive(pid)).toBe(true);
    expect(existsSync(`${ffDir(sb)}.sessions`)).toBe(false);
    await releaseSession(sb, first, 'hub1');
    await releaseSession(sb, second, 'hub2');
    await waitFor(() => !isAlive(pid), 10_000);
    expect(existsSync(hubStateOf(sb))).toBe(false);
  }, 60_000);

  it('starts @mozilla/firefox-mcp to connect to the Marionette port of its session, with the plugin tool list', async () => {
    const sb = makeSandbox({ chrome: false });
    writeUserConfig(sb, FF);
    const session = holdSession(sb, 'argv');
    await waitFor(() => existsSync(join(sb.root, 'npx-argv.json')));
    const port = Number(argValue(argvOf(sb, 'argv'), '--marionette-port'));
    expect(argvOf(sb, 'argv')).toEqual([
      '-y',
      `@mozilla/firefox-mcp@${FIREFOX_MCP_VERSION}`,
      '--connect-existing',
      '--marionette-port',
      String(port),
      '--tools',
      'pages,snapshot,input,screenshot,downloads,print,script,utilities,management,screencast',
    ]);
    expect(await accepts(port)).toBe(true);
    await releaseSession(sb, session, 'argv');
  }, 60_000);

  it('gives each session its own geckodriver cache folder under the shared root', async () => {
    const sb = makeSandbox({ chrome: false });
    writeUserConfig(sb, FF);
    const first = holdSession(sb, 'gda');
    await waitFor(() => existsSync(join(sb.root, 'npx-gd-gda.txt')));
    const second = holdSession(sb, 'gdb');
    await waitFor(() => existsSync(join(sb.root, 'npx-gd-gdb.txt')));
    const root = join(sb.home, '.omc', 'browser', '.geckodriver');
    const cacheA = readFileSync(join(sb.root, 'npx-gd-gda.txt'), 'utf8');
    const cacheB = readFileSync(join(sb.root, 'npx-gd-gdb.txt'), 'utf8');
    expect(cacheA.startsWith(join(root, 'run-'))).toBe(true);
    expect(cacheB.startsWith(join(root, 'run-'))).toBe(true);
    expect(cacheA).not.toBe(cacheB);
    await releaseSession(sb, first, 'gda');
    await releaseSession(sb, second, 'gdb');
  }, 60_000);

  it('a SIGTERM to the launcher ends its firefox-mcp child and frees its Marionette port', async () => {
    const sb = makeSandbox({ chrome: false });
    writeUserConfig(sb, FF);
    // The launcher runs as the child itself, so the signal reaches the launcher and not a shell in between.
    const launcherProcess = spawn(process.execPath, [SCRIPT, 'run'], {
      cwd: sb.root,
      env: sandboxEnv(sb, { ...hubEnv, OMC_BROWSER_PROFILE: 'ff', FAKE_NPX_ID: 'term', FAKE_NPX_RELEASE: join(sb.root, 'release-term') }),
      stdio: 'ignore',
    });
    const exited = new Promise<number | null>((resolveExit) => launcherProcess.on('exit', (code) => resolveExit(code)));
    await waitFor(() => existsSync(join(sb.root, 'npx-term.json')));
    const port = Number(argValue(argvOf(sb, 'term'), '--marionette-port'));
    expect(await accepts(port)).toBe(true);
    launcherProcess.kill('SIGTERM');
    await exited;
    expect(await accepts(port)).toBe(false);
    await waitFor(() => !existsSync(hubStateOf(sb)), 10_000);
  }, 60_000);

  // A stand-in for the hub. It takes one registration, appends the register line it gets to register.jsonl, answers ok, and exits
  // when the launcher closes the registration, leaving hub-closed behind.
  function fakeHubEnv(sb: Sandbox): Record<string, string> {
    const script = join(sb.root, 'fake-hub.mjs');
    const protocol = pathToFileURL(join(REPO, 'scripts', 'lib', 'firefox-hub-protocol.mjs')).href;
    const session = pathToFileURL(join(REPO, 'scripts', 'lib', 'browser-session.mjs')).href;
    writeFileSync(script, `
import { createServer } from 'node:net';
import { appendFileSync, writeFileSync } from 'node:fs';
import { HUB_PROTOCOL, hubPaths, readLine, sendLine, writeHubState } from '${protocol}';
import { startTimeOf } from '${session}';
const profile = process.argv[process.argv.indexOf('--profile') + 1];
const root = ${JSON.stringify(sb.root)};
const server = createServer(async (socket) => {
  socket.on('error', () => {});
  let line;
  try {
    line = (await readLine(socket)).value;
  } catch {
    socket.destroy();
    return;
  }
  appendFileSync(root + '/register.jsonl', JSON.stringify(line) + String.fromCharCode(10));
  sendLine(socket, { ok: true, agent: 'stand-in' });
  socket.on('close', () => {
    writeFileSync(root + '/hub-closed', '');
    process.exit(0);
  });
});
server.listen(0, '127.0.0.1', () => {
  writeHubState(hubPaths(profile).state, { protocol: HUB_PROTOCOL, pid: process.pid, start: startTimeOf(process.pid) ?? '', port: server.address().port, token: 'f'.repeat(64) });
});
`);
    return { OMC_FIREFOX_HUB_SCRIPT: script };
  }

  const registerOf = (sb: Sandbox) => JSON.parse(readFileSync(join(sb.root, 'register.jsonl'), 'utf8').split('\n')[0]);

  it('hands the hub the Firefox found on PATH and headless true from the profile', async () => {
    const sb = makeSandbox({ chrome: false });
    writeUserConfig(sb, FF);
    const session = startSession(sb, { ...fakeHubEnv(sb), OMC_BROWSER_PROFILE: 'ff', FAKE_NPX_ID: 'reg-path', FAKE_NPX_RELEASE: join(sb.root, 'release-reg-path') });
    await waitFor(() => existsSync(join(sb.root, 'npx-reg-path.json')));
    expect(registerOf(sb)).toMatchObject({ op: 'register', firefoxPath: join(sb.bin, 'firefox'), headless: true });
    await releaseSession(sb, session, 'reg-path');
  }, 60_000);

  it('hands the hub the executablePath of the profile and headless false from the profile', async () => {
    const sb = makeSandbox({ chrome: false });
    const custom = join(sb.root, 'custom-firefox');
    writeExecutable(custom, '');
    writeUserConfig(sb, { browser: { profiles: { ff: { browser: 'firefox', headless: false, executablePath: custom } } } });
    const session = startSession(sb, { ...fakeHubEnv(sb), OMC_BROWSER_PROFILE: 'ff', FAKE_NPX_ID: 'reg-exe', FAKE_NPX_RELEASE: join(sb.root, 'release-reg-exe') });
    await waitFor(() => existsSync(join(sb.root, 'npx-reg-exe.json')));
    expect(registerOf(sb)).toMatchObject({ op: 'register', firefoxPath: custom, headless: false });
    await releaseSession(sb, session, 'reg-exe');
  }, 60_000);

  it('doctor --deep closes the hub when the geckodriver cache cannot be opened', async () => {
    const sb = makeSandbox({ chrome: false });
    writeUserConfig(sb, FF);
    // A file where the cache folder goes: opening the cache fails after the hub has taken the session.
    mkdirSync(join(sb.home, '.omc', 'browser'), { recursive: true });
    writeFileSync(join(sb.home, '.omc', 'browser', '.geckodriver'), '');
    // The launcher runs in this process, so the folders it reads through homedir() are those of the sandbox while it runs.
    const home = process.env.HOME;
    process.env.HOME = sb.home;
    const lines: string[] = [];
    try {
      const code = await launcherMain(['doctor', '--profile', 'ff', '--deep'], {
        env: sandboxEnv(sb, fakeHubEnv(sb)),
        cwd: sb.root,
        nodeVersion: '22.0.0',
        platform: 'linux',
        out: (line: string) => lines.push(line),
      });
      expect(code).toBe(1);
      expect(lines.some((line) => line.startsWith('fail tools/list:'))).toBe(true);
      await waitFor(() => existsSync(join(sb.root, 'hub-closed')), 5_000);
    } finally {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      // Only a hub that was left open is still alive here; ending it keeps this test from leaving a process behind.
      try {
        process.kill(JSON.parse(readFileSync(hubStateOf(sb), 'utf8')).pid, 'SIGTERM');
      } catch {
        // the stand-in has already exited, or never wrote its state
      }
    }
  }, 60_000);

  // A stand-in for the client of the hub that honours the signal: its wait for a hub that never comes up ends when the signal aborts.
  // A preload registers a loader hook that puts it in place of the real client, for the launcher process only.
  function abortableHubEnv(sb: Sandbox): Record<string, string> {
    const client = join(sb.root, 'abortable-hub-client.mjs');
    writeFileSync(client, `
import { writeFileSync } from 'node:fs';
export function openFirefoxHubSession({ signal }) {
  writeFileSync(${JSON.stringify(join(sb.root, 'hub-open'))}, '');
  // A timer keeps the process alive while the wait lasts, as the sockets of the real client do.
  const alive = setInterval(() => {}, 60_000);
  return new Promise((_resolve, reject) => {
    const abort = () => {
      clearInterval(alive);
      writeFileSync(${JSON.stringify(join(sb.root, 'hub-aborted'))}, '');
      reject(new Error('the wait for the Firefox hub was aborted'));
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}
`);
    const hooks = join(sb.root, 'swap-client-hooks.mjs');
    writeFileSync(hooks, `
import { pathToFileURL } from 'node:url';
export async function resolve(specifier, context, next) {
  if (specifier === './lib/firefox-hub-client.mjs' && String(context.parentURL).endsWith('/scripts/browser-mcp.mjs')) {
    return { url: pathToFileURL(${JSON.stringify(client)}).href, shortCircuit: true };
  }
  return next(specifier, context);
}
`);
    const preload = join(sb.root, 'swap-client.mjs');
    writeFileSync(preload, `import { register } from 'node:module'; register(${JSON.stringify(pathToFileURL(hooks).href)});`);
    return { NODE_OPTIONS: `--import ${JSON.stringify(pathToFileURL(preload).href)}` };
  }

  it('a SIGTERM while the Firefox hub is still opening ends the launcher with the SIGTERM exit code and shows no error', async () => {
    const sb = makeSandbox({ chrome: false });
    writeUserConfig(sb, FF);
    const launcherProcess = spawn(process.execPath, [SCRIPT, 'run'], {
      cwd: sb.root,
      env: sandboxEnv(sb, { ...abortableHubEnv(sb), OMC_BROWSER_PROFILE: 'ff', FAKE_NPX_ID: 'opening', FAKE_NPX_RELEASE: join(sb.root, 'release-opening') }),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    launcherProcess.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const exited = new Promise<number | null>((resolveExit) => launcherProcess.on('exit', (code) => resolveExit(code)));
    await waitFor(() => existsSync(join(sb.root, 'hub-open')));
    launcherProcess.kill('SIGTERM');
    expect(await exited).toBe(143);
    expect(existsSync(join(sb.root, 'hub-aborted'))).toBe(true);
    expect(stderr).not.toContain('omc-browser');
    expect(existsSync(join(sb.root, 'npx-opening.json'))).toBe(false);
  }, 60_000);

  it('doctor --deep lists the tools through a hub session, and leaves no hub behind', async () => {
    const sb = makeSandbox({ chrome: false });
    writeUserConfig(sb, FF);
    const result = launcher(sb, ['doctor', '--profile', 'ff', '--deep'], { ...hubEnv, FAKE_MCP_MODE: 'success' });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('ok tools/list');
    await waitFor(() => !existsSync(hubStateOf(sb)), 10_000);
  }, 60_000);

  it('refuses a Firefox profile in attach mode, and says OMC starts that Firefox', async () => {
    await expect(loadBrowserProfiles(JSON.stringify({ browser: { profiles: { ff: { browser: 'firefox', mode: 'attach', cdpUrl: 'http://127.0.0.1:9222' } } } })))
      .rejects.toThrow(/Firefox is started by OMC and cannot attach to a running browser$/);
  });

  it('refuses a Snap Firefox on run and reports it on doctor: the profile dir under ~/.omc cannot be read by it', () => {
    const sb = makeSandbox({ chrome: false });
    // The Ubuntu /usr/bin/firefox shape: a shell script that starts the Snap.
    writeFileSync(join(sb.bin, 'firefox'), '#!/bin/sh\nexec /snap/bin/firefox "$@"\n');
    chmodSync(join(sb.bin, 'firefox'), 0o755);
    writeUserConfig(sb, FF);
    const run = launcher(sb, ['run', '--profile', 'ff'], { ...hubEnv, FAKE_NPX_ID: 'ffsnap' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('is a Snap package');
    expect(existsSync(join(sb.root, 'npx-ffsnap.json'))).toBe(false);
    expect(existsSync(ffDir(sb))).toBe(false);
    expect(existsSync(hubStateOf(sb))).toBe(false);
    const doctor = launcher(sb, ['doctor', '--profile', 'ff']);
    expect(doctor.status).toBe(1);
    expect(doctor.stdout).toMatch(/fail firefox: the Firefox at .* is a Snap package/);
  }, 60_000);

  it('doctor finds the Firefox on PATH for a native profile, and warns with the install advice when the executable is missing', () => {
    const sb = makeSandbox({ chrome: false });
    writeExecutable(join(sb.bin, 'firefox'), '');
    writeUserConfig(sb, { browser: { profiles: { ff: { browser: 'firefox' } } } });
    const found = launcher(sb, ['doctor', '--profile', 'ff']);
    expect(found.status, `${found.stdout}${found.stderr}`).toBe(0);
    expect(found.stdout).toContain('ok driver: native');
    expect(found.stdout).toContain(`ok firefox: ${join(sb.bin, 'firefox')}`);

    writeUserConfig(sb, { browser: { profiles: { ff: { browser: 'firefox', executablePath: join(sb.root, 'no-firefox') } } } });
    const missing = launcher(sb, ['doctor', '--profile', 'ff']);
    expect(missing.status).toBe(0);
    expect(missing.stdout).toContain('warn firefox: no Firefox executable found: install Firefox');
  });
});

// The window of a native Chrome session: opened before the server starts, closed after it exits, and no other window is touched.
describe.runIf(NODE_22_OR_NEWER)('native chrome session window', () => {
  const windowCalls = (sb: Sandbox): Array<{ id: number; method: string; params: Record<string, unknown> }> =>
    readLines(join(sb.root, 'windows.log')).map((line) => JSON.parse(line));

  it('opens the session window before the server starts, and closes that window after it exits', async () => {
    const sb = makeSandbox({ chrome: true });
    const session = startSession(sb, { FAKE_NPX_ID: 'win', FAKE_NPX_RELEASE: join(sb.root, 'release-win') });
    await waitFor(() => existsSync(join(sb.root, 'npx-win.json')));
    // The server has started, so its window was opened first and is not closed yet.
    expect(windowCalls(sb).map((call) => call.method)).toEqual(['Target.createTarget']);
    expect(windowCalls(sb)[0].params).toEqual({ url: 'about:blank', newWindow: true });

    writeFileSync(join(sb.root, 'release-win'), '');
    await session.done;
    const calls = windowCalls(sb);
    expect(calls.map((call) => call.method)).toEqual(['Target.createTarget', 'Target.closeTarget']);
    // Only the window the session opened is closed.
    expect(calls[1].params).toEqual({ targetId: 'W1' });
  }, 60_000);

  it('reports a window that cannot be opened, and runs the session without one', () => {
    const sb = makeSandbox({ chrome: true });
    const result = launcher(sb, ['run'], { FAKE_NPX_ID: 'nowin', FAKE_CHROME_WINDOW_FAIL: 'create' });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stderr).toContain('cannot open a window for this session');
    expect(existsSync(join(sb.root, 'npx-nowin.json'))).toBe(true);
    expect(windowCalls(sb).map((call) => call.method)).toEqual(['Target.createTarget']);
  }, 60_000);

  it('reports a window that cannot be closed, and the session still ends with status 0', () => {
    const sb = makeSandbox({ chrome: true });
    const result = launcher(sb, ['run'], { FAKE_NPX_ID: 'noclose', FAKE_CHROME_WINDOW_FAIL: 'close' });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stderr).toContain('cannot close the window of this session');
    expect(windowCalls(sb).map((call) => call.method)).toEqual(['Target.createTarget', 'Target.closeTarget']);
  }, 60_000);

  it('doctor --deep opens its window before the server starts and closes it after the tools are listed', () => {
    const sb = makeSandbox({ chrome: true });
    const result = launcher(sb, ['doctor', '--deep'], { FAKE_MCP_MODE: 'success' });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(windowCalls(sb).map((call) => call.method)).toEqual(['Target.createTarget', 'Target.closeTarget']);
  }, 60_000);
});

// The relay of a native Chrome session. The in-process tests drive relayStdio with a fake server (a child process that logs what it
// gets) and a fake browser on a DevTools WebSocket. The launcher tests run `run` with the fake Chrome and the fake server in relay mode.
describe.runIf(NODE_22_OR_NEWER)('native chrome relay', () => {
  // The fake server answers tools/call: list_pages lists the pages window.open made (evaluated.log), navigate_page and the rest
  // echo. Every line it gets goes to raw.log, and its stdin end goes there too. FAKE_LIST_DELAY_MS delays list_pages, FAKE_LIST_ERROR
  // makes it fail, FAKE_LIST_ISERROR answers it with isError, FAKE_NO_TAG leaves the tags out of its pages, and FAKE_STRAY_OWN adds an
  // answer with an id the relay sent to itself and no longer waits for.
  const SERVER_SCRIPT = `
const fs = require('fs');
const path = require('path');
const root = process.env.FAKE_ROOT;
const rawLog = path.join(root, 'raw.log');
// Like the browser maker's server, the answer to a cancelled call is never sent. FAKE_LATE_CANCELLED sends it late anyway, so a
// test can check that the relay drops it.
const cancelledIds = new Set();
const reply = (id, result) => {
  if (cancelledIds.has(JSON.stringify(id))) {
    if (process.env.FAKE_LATE_CANCELLED) setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n'), 300);
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
};
function pagesText() {
  const lines = ['## Pages', '1: https://other.test [selected]'];
  const file = path.join(root, 'evaluated.log');
  const evaluated = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const tags = process.env.FAKE_NO_TAG ? [] : [...evaluated.matchAll(/#omc-([0-9a-f]+)/g)].map((match) => match[1]);
  tags.forEach((tag, index) => lines.push((index + 2) + ': about:blank#omc-' + tag));
  return lines.join('\\n');
}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    fs.appendFileSync(rawLog, line + '\\n');
    const message = JSON.parse(line);
    if (message.method === 'notifications/cancelled') { cancelledIds.add(JSON.stringify(message.params.requestId)); continue; }
    // FAKE_INSTRUCTIONS is the server's own instructions; FAKE_INIT_ERROR answers initialize with an error.
    if (message.method === 'initialize') {
      if (process.env.FAKE_INIT_ERROR) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'no init' } }) + '\\n');
      else reply(message.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1.0.0' }, instructions: process.env.FAKE_INSTRUCTIONS });
      continue;
    }
    if (message.method !== 'tools/call') continue;
    if (process.env.FAKE_STRAY_OWN) reply('omc-relay:99', { content: [{ type: 'text', text: 'LEAKED' }] });
    const name = message.params.name;
    const args = message.params.arguments || {};
    if (name === 'list_pages') {
      const answer = () => {
        if (process.env.FAKE_LIST_ERROR) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'list failed' } }) + '\\n');
        else if (process.env.FAKE_LIST_ISERROR) reply(message.id, { isError: true, content: [{ type: 'text', text: 'boom' }] });
        else reply(message.id, { content: [{ type: 'text', text: pagesText() }] });
      };
      const delay = Number(process.env.FAKE_LIST_DELAY_MS || 0);
      if (delay > 0) setTimeout(answer, delay);
      else answer();
    } else if (name === 'new_page') {
      // FAKE_SERVER_PAGES=n: the server opens n pages at once, on the call (server-pages.log: a line of id and url, listed as page targets of the
      // browser); FAKE_NEWPAGE_ISERROR answers with an error and opens none; FAKE_NEWPAGE_DELAY_MS delays the answer only.
      if (!process.env.FAKE_NEWPAGE_ISERROR) {
        const file = path.join(root, 'server-pages.log');
        for (let index = 0; index < Number(process.env.FAKE_SERVER_PAGES || 0); index++) {
          const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\\n').filter((id) => id !== '').length : 0;
          fs.appendFileSync(file, 'S' + (existing + 1) + ' ' + args.url + '\\n');
        }
      }
      const answer = () => {
        if (process.env.FAKE_NEWPAGE_ISERROR) {
          reply(message.id, { isError: true, content: [{ type: 'text', text: 'no page' }] });
          return;
        }
        // The answer names every page of the server, numbered from 2 after the session's pages: that is how a test checks a page's URL.
        const file = path.join(root, 'server-pages.log');
        const pages = fs.existsSync(file) && !process.env.FAKE_ANSWER_NO_PAGES ? fs.readFileSync(file, 'utf8').split('\\n').filter((line) => line !== '') : [];
        const lines = ['## Pages', '1: https://other.test [selected]'];
        pages.forEach((page, index) => lines.push((index + 2) + ': ' + page.split(' ')[1]));
        const text = pages.length === 0 ? 'new_page ok' : 'new_page ok\\n' + lines.join('\\n');
        reply(message.id, { content: [{ type: 'text', text }] });
      };
      const delay = Number(process.env.FAKE_NEWPAGE_DELAY_MS || 0);
      if (delay > 0) setTimeout(answer, delay);
      else answer();
    } else if (name === 'navigate_page') {
      // FAKE_NAVIGATE_DELAY_MS delays the answer, so a cancel can arrive while the navigate is in flight.
      const navDelay = Number(process.env.FAKE_NAVIGATE_DELAY_MS || 0);
      const answer = () => reply(message.id, { content: [{ type: 'text', text: 'navigated page ' + args.pageId + ' to ' + args.url }] });
      if (navDelay > 0) setTimeout(answer, navDelay);
      else answer();
    } else {
      reply(message.id, { content: [{ type: 'text', text: name + ' ok' }] });
    }
  }
});
process.stdin.on('end', () => { fs.appendFileSync(rawLog, 'STDIN-ENDED\\n'); process.exit(0); });
`;

  interface FakeBrowser {
    wsUrl: string;
    evaluations: Array<{ path: string; expression: string; userGesture: unknown }>;
    tabs: Array<{ targetId: string; url: string }>;
    closed: string[];
    listings: number;
    // The page targets of the browser: the window W1 and the other session's page, plus what a test adds. Changing it changes
    // what Target.getTargets lists.
    pages: Array<{ targetId: string; type: string; url: string; openerId?: string }>;
    // The windows that Target.createTarget opened, in order (W2, W3, ...).
    created: string[];
    close: () => void;
  }

  // The pages that the fake server opened (server-pages.log), as page targets of the browser.
  function readServerPages(root: string): Array<{ targetId: string; type: string; url: string }> {
    const file = join(root, 'server-pages.log');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').filter((line) => line !== '').map((line) => {
      const [targetId, url] = line.split(' ');
      return { targetId, type: 'page', url };
    });
  }

  // A DevTools endpoint for the browser and for its pages, on one port. Runtime.evaluate on a page runs window.open: with a tag it
  // makes a page whose fragment is the tag (with `refuse`, the script throws instead). Target.getTargets lists the window W1, a page
  // of another session (OTHER), and the pages made so far. Target.closeTarget records the id it closes.
  // closeDelayMs delays the answer to Target.closeTarget, so a test can act while a page of the session is being closed.
  async function fakeBrowser(root: string, refuse: boolean, closeDelayMs = 0): Promise<FakeBrowser> {
    const evaluations: FakeBrowser['evaluations'] = [];
    const tabs: FakeBrowser['tabs'] = [];
    const closed: string[] = [];
    const pages: FakeBrowser['pages'] = [{ targetId: 'W1', type: 'page', url: 'about:blank' }, { targetId: 'OTHER', type: 'page', url: 'https://other.test/' }];
    const created: string[] = [];
    let listingCount = 0;
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolveListen) => wss.once('listening', () => resolveListen()));
    const port = (wss.address() as AddressInfo).port;
    wss.on('connection', (socket, request) => {
      socket.on('message', (data) => {
        const message = JSON.parse(String(data));
        if (message.method === 'Runtime.evaluate') {
          const { expression, userGesture } = message.params;
          evaluations.push({ path: request.url ?? '', expression, userGesture });
          // A window that is not listed (closed) cannot run the script: the command is refused, as Chrome refuses it.
          const windowId = decodeURIComponent((request.url ?? '').split('/').pop() ?? '');
          if (!pages.some((page) => page.targetId === windowId)) {
            socket.send(JSON.stringify({ id: message.id, error: { code: -32000, message: 'No target with given id found' } }));
            return;
          }
          appendFileSync(join(root, 'evaluated.log'), `${expression}\n`);
          const match = /#omc-([0-9a-f]+)/.exec(expression);
          if (!refuse && match) tabs.push({ targetId: `T${tabs.length + 1}`, url: `about:blank#omc-${match[1]}` });
          const result = refuse ? { exceptionDetails: { text: 'Uncaught' } } : { result: { type: 'object' } };
          socket.send(JSON.stringify({ id: message.id, result }));
        } else if (message.method === 'Target.getTargets') {
          listingCount += 1;
          const open = tabs.filter((tab) => !closed.includes(tab.targetId));
          socket.send(JSON.stringify({ id: message.id, result: { targetInfos: [...pages, ...readServerPages(root), ...open] } }));
        } else if (message.method === 'Target.createTarget') {
          const targetId = `W${created.length + 2}`;
          created.push(targetId);
          pages.push({ targetId, type: 'page', url: 'about:blank' });
          socket.send(JSON.stringify({ id: message.id, result: { targetId } }));
        } else if (message.method === 'Target.closeTarget') {
          closed.push(message.params.targetId);
          setTimeout(() => socket.send(JSON.stringify({ id: message.id, result: {} })), closeDelayMs);
        }
      });
    });
    return {
      wsUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
      evaluations,
      tabs,
      closed,
      pages,
      created,
      // The listings of the targets so far (Target.getTargets).
      get listings() { return listingCount; },
      close: () => wss.close(),
    };
  }

  // A relay between a client (the test) and the fake server. `sessionWindow` is the window the session opened, or null for none.
  function startRelay(sb: Sandbox, sessionWindow: { wsUrl: string; targetId: string; tabs: string[] } | null, extra: Record<string, string> = {}) {
    writeFileSync(join(sb.root, 'server.cjs'), SERVER_SCRIPT);
    const server = spawn(process.execPath, [join(sb.root, 'server.cjs')], {
      cwd: sb.root,
      env: { ...process.env, FAKE_ROOT: sb.root, ...extra },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const input = new PassThrough();
    const output = new PassThrough();
    output.setEncoding('utf8');
    let text = '';
    output.on('data', (chunk: string) => {
      text += chunk;
    });
    const { drained } = relayStdio({ server, input, output, sessionWindow });
    const exited = new Promise<number | null>((resolveExit) => server.on('close', (code) => resolveExit(code)));
    return {
      output,
      drained,
      send: (message: unknown) => input.write(`${JSON.stringify(message)}\n`),
      sendRaw: (chunk: string) => input.write(chunk),
      clientLines: (): Array<Record<string, any>> => text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line)),
      exited,
      end: () => input.end(),
      kill: () => server.kill(),
    };
  }

  // The lines the fake server got, as sent; the stdin end marker is left out.
  const serverLines = (sb: Sandbox): string[] => readLines(join(sb.root, 'raw.log')).filter((line) => line !== 'STDIN-ENDED');
  const newPage = (id: number, args: Record<string, unknown>) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'new_page', arguments: args } });
  const listPages = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'list_pages', arguments: {} } });
  const navigates = (sb: Sandbox) => serverLines(sb).map((line) => JSON.parse(line)).filter((message) => message.params?.name === 'navigate_page');
  const closedTargets = (sb: Sandbox): string[] => readLines(join(sb.root, 'windows.log'))
    .map((line) => JSON.parse(line))
    .filter((message) => message.method === 'Target.closeTarget')
    .map((message) => message.params.targetId);

  it('opens a new page in the session window, navigates it to the URL, and answers with no answer of the relay itself', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow);
    try {
      relay.send(newPage(7, { url: 'https://example.com/a', timeout: 3000 }));
      await waitFor(() => relay.clientLines().length === 1);

      expect(browser.evaluations).toHaveLength(1);
      expect(browser.evaluations[0].path).toBe('/devtools/page/W1');
      expect(browser.evaluations[0].expression).toMatch(/^window\.open\('about:blank#omc-[0-9a-f]+', '_blank', 'noopener'\)$/);
      expect(browser.evaluations[0].userGesture).toBe(true);
      expect(sessionWindow.tabs).toEqual(['T1']);
      expect(navigates(sb)).toEqual([{ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'navigate_page', arguments: { type: 'url', url: 'https://example.com/a', pageId: 2, timeout: 3000 } } }]);
      expect(serverLines(sb).some((line) => line.includes('"name":"new_page"'))).toBe(false);
      // The relay's own list_pages went to the server under its own id, and its answer stayed off the client.
      expect(serverLines(sb).some((line) => line.includes('"id":"omc-relay:'))).toBe(true);
      expect(relay.clientLines()).toEqual([{ jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: "navigated page 2 to https://example.com/a\nOpened page 2 in this session's window." }] } }]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('adds the sign-in rule after the server instructions in the answer to initialize', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] }, { FAKE_INSTRUCTIONS: 'Server text.' });
    try {
      relay.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      await waitFor(() => relay.clientLines().length === 1);
      const result = relay.clientLines()[0].result;
      expect(result.protocolVersion).toBe('2024-11-05');
      expect(result.serverInfo).toEqual({ name: 'fake', version: '1.0.0' });
      expect(result.instructions.startsWith('Server text.\n\nSign-in pages: when a page shows a sign-in form, stop.')).toBe(true);
      expect(result.instructions).toContain('Ask the user to sign in once in a visible browser window');
      expect(result.instructions).toContain('do not ask for one in the chat');
      expect(result.instructions).toContain('set headless: false for this profile and restart Claude Code');
      expect(result.instructions.endsWith('use only those values.')).toBe(true);
      expect(serverLines(sb).some((line) => line.includes('"method":"initialize"'))).toBe(true);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('adds the sign-in rule as the only instructions when the server sends none', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] });
    try {
      relay.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await waitFor(() => relay.clientLines().length === 1);
      expect(relay.clientLines()[0].result.instructions.startsWith('Sign-in pages: ')).toBe(true);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('adds the sign-in rule to the answer to initialize when the session has no window, as when its window could not be opened', async () => {
    const sb = makeSandbox({ chrome: false });
    const relay = startRelay(sb, null, { FAKE_INSTRUCTIONS: 'Server text.' });
    try {
      relay.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await waitFor(() => relay.clientLines().length === 1);
      const result = relay.clientLines()[0].result;
      expect(result.serverInfo).toEqual({ name: 'fake', version: '1.0.0' });
      expect(result.instructions.startsWith('Server text.\n\nSign-in pages: when a page shows a sign-in form, stop.')).toBe(true);
      expect(result.instructions.endsWith('use only those values.')).toBe(true);
    } finally {
      relay.kill();
    }
  }, 60_000);

  it('passes an error answer to initialize on unchanged', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const failing = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] }, { FAKE_INIT_ERROR: '1' });
    try {
      failing.send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
      await waitFor(() => failing.clientLines().length === 1);
      expect(failing.clientLines()[0]).toEqual({ jsonrpc: '2.0', id: 2, error: { code: -32600, message: 'no init' } });
    } finally {
      failing.kill();
      browser.close();
    }
  }, 60_000);

  it('names the pages this session opened in list_pages, and keeps the other pages of the browser in the answer', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] });
    try {
      relay.send(newPage(7, { url: 'https://example.com/a' }));
      await waitFor(() => relay.clientLines().length === 1);
      relay.send(listPages(8));
      await waitFor(() => relay.clientLines().length === 2);
      const text: string = relay.clientLines()[1].result.content[0].text;
      expect(text).toContain('1: https://other.test [selected]');
      expect(text.endsWith('\nPages opened by this session: 2')).toBe(true);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('says no page is opened by the session before one is', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] });
    try {
      relay.send(listPages(8));
      await waitFor(() => relay.clientLines().length === 1);
      expect(relay.clientLines()[0].result.content[0].text).toBe('## Pages\n1: https://other.test [selected]\nPages opened by this session: none');
      expect(browser.evaluations).toHaveLength(0);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('passes the new_page on unchanged when window.open fails in the session window, and records no page', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, true);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow);
    try {
      const message = newPage(9, { url: 'https://example.com/b' });
      relay.send(message);
      await waitFor(() => relay.clientLines().length === 1, 30_000);
      expect(serverLines(sb)).toContain(JSON.stringify(message));
      expect(navigates(sb)).toEqual([]);
      expect(sessionWindow.tabs).toEqual([]);
      expect(relay.clientLines()).toEqual([{ jsonrpc: '2.0', id: 9, result: { content: [{ type: 'text', text: 'new_page ok' }] } }]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('closes the page it made and passes the new_page on unchanged when list_pages fails', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_LIST_ERROR: '1' });
    try {
      const message = newPage(10, { url: 'https://example.com/c' });
      relay.send(message);
      await waitFor(() => relay.clientLines().length === 1);
      expect(serverLines(sb)).toContain(JSON.stringify(message));
      expect(navigates(sb)).toEqual([]);
      expect(browser.closed).toEqual(['T1']);
      expect(sessionWindow.tabs).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('waits for a slow list_pages as long as the server runs, and still moves the page', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] }, { FAKE_LIST_DELAY_MS: '6000' });
    try {
      relay.send(newPage(11, { url: 'https://example.com/slow' }));
      await waitFor(() => relay.clientLines().length === 1, 30_000);
      expect(navigates(sb).map((message) => message.params.arguments.pageId)).toEqual([2]);
      expect(relay.clientLines()[0].result.content[0].text).toBe("navigated page 2 to https://example.com/slow\nOpened page 2 in this session's window.");
      expect(browser.closed).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('never sends an answer with the relay\'s own id to the client', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] }, { FAKE_STRAY_OWN: '1' });
    try {
      relay.send(newPage(12, { url: 'https://example.com/d' }));
      await waitFor(() => relay.clientLines().length === 1);
      relay.send(listPages(13));
      await waitFor(() => relay.clientLines().length === 2);
      expect(JSON.stringify(relay.clientLines())).not.toContain('LEAKED');
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('ends the search at once when list_pages answers with isError, and passes the new_page on unchanged', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_LIST_ISERROR: '1' });
    try {
      const message = newPage(18, { url: 'https://example.com/g' });
      relay.send(message);
      await waitFor(() => relay.clientLines().length === 1);
      expect(serverLines(sb).filter((line) => line.includes('"list_pages"')).length).toBe(1);
      expect(serverLines(sb)).toContain(JSON.stringify(message));
      expect(navigates(sb)).toEqual([]);
      expect(browser.closed).toEqual(['T1']);
      expect(sessionWindow.tabs).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('ends the search after five list_pages answers and five seconds without the tag, closes the page, and passes the new_page on unchanged', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_NO_TAG: '1' });
    try {
      const message = newPage(19, { url: 'https://example.com/i' });
      const started = Date.now();
      relay.send(message);
      await waitFor(() => relay.clientLines().length === 1);
      // Five answers come in about 1.25 s; the search goes on until five seconds have passed.
      expect(Date.now() - started).toBeGreaterThanOrEqual(5_000);
      expect(serverLines(sb).filter((line) => line.includes('"list_pages"')).length).toBeGreaterThanOrEqual(5);
      expect(serverLines(sb)).toContain(JSON.stringify(message));
      expect(navigates(sb)).toEqual([]);
      expect(browser.closed).toEqual(['T1']);
      expect(sessionWindow.tabs).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('stops the search of a cancelled new_page at once: its page is closed and the new_page is not sent', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_NO_TAG: '1', FAKE_LIST_DELAY_MS: '300' });
    try {
      relay.send(newPage(40, { url: 'https://example.com/h' }));
      await waitFor(() => serverLines(sb).some((line) => line.includes('"list_pages"')));
      relay.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 40, reason: 'user' } });
      await waitFor(() => browser.closed.length === 1);
      await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
      expect(serverLines(sb).some((line) => line.includes('"new_page"'))).toBe(false);
      expect(navigates(sb)).toEqual([]);
      expect(serverLines(sb).filter((line) => line.includes('"list_pages"')).length).toBeLessThan(5);
      expect(relay.clientLines()).toEqual([]);
      expect(sessionWindow.tabs).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('stops the search when the client ends its input: the page is closed, the new_page is not sent, and the server ends', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_NO_TAG: '1', FAKE_LIST_DELAY_MS: '300' });
    try {
      relay.send(newPage(41, { url: 'https://example.com/j' }));
      await waitFor(() => serverLines(sb).some((line) => line.includes('"list_pages"')));
      relay.end();
      expect(await relay.exited).toBe(0);
      expect(browser.closed).toEqual(['T1']);
      expect(serverLines(sb).some((line) => line.includes('"new_page"'))).toBe(false);
      expect(readLines(join(sb.root, 'raw.log'))).toContain('STDIN-ENDED');
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('lets a ping pass while a new page is searched for, and holds a tools/call until the search ends', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] }, { FAKE_LIST_DELAY_MS: '1500' });
    try {
      relay.send(newPage(50, { url: 'https://example.com/k' }));
      relay.send({ jsonrpc: '2.0', id: 51, method: 'ping' });
      relay.send({ jsonrpc: '2.0', id: 52, method: 'tools/call', params: { name: 'take_snapshot', arguments: {} } });
      await waitFor(() => serverLines(sb).some((line) => line.includes('"ping"')));
      expect(navigates(sb)).toEqual([]);
      await waitFor(() => relay.clientLines().length === 2);
      const lines = serverLines(sb);
      const navigateAt = lines.findIndex((line) => line.includes('"navigate_page"'));
      const snapshotAt = lines.findIndex((line) => line.includes('"take_snapshot"'));
      expect(navigateAt).toBeGreaterThanOrEqual(0);
      expect(snapshotAt).toBeGreaterThan(navigateAt);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('passes every message unchanged when the session has no window', async () => {
    const sb = makeSandbox({ chrome: false });
    const relay = startRelay(sb, null);
    try {
      const message = newPage(14, { url: 'https://example.com/e' });
      relay.send(message);
      await waitFor(() => relay.clientLines().length === 1);
      expect(serverLines(sb)).toEqual([JSON.stringify(message)]);
      relay.send(listPages(15));
      await waitFor(() => relay.clientLines().length === 2);
      expect(relay.clientLines()[1].result.content[0].text).toBe('## Pages\n1: https://other.test [selected]');
    } finally {
      relay.kill();
    }
  }, 60_000);

  it('passes other messages on unchanged, and a new_page with isolatedContext too', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] });
    try {
      const sent = [
        { jsonrpc: '2.0', id: 16, method: 'tools/list' },
        newPage(17, { url: 'https://example.com/f', isolatedContext: 'ctx' }),
        { jsonrpc: '2.0', method: 'notifications/initialized' },
      ].map((message) => JSON.stringify(message));
      for (const line of sent) relay.sendRaw(`${line}\n`);
      await waitFor(() => serverLines(sb).length === 3);
      expect(serverLines(sb)).toEqual(sent);
      expect(browser.evaluations).toHaveLength(0);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('joins a message that arrives in pieces, and splits two messages that arrive in one piece', async () => {
    const sb = makeSandbox({ chrome: false });
    const relay = startRelay(sb, null);
    try {
      const [a, b, c] = [21, 22, 23].map((id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' }));
      relay.sendRaw(a.slice(0, 10));
      relay.sendRaw(`${a.slice(10)}\n${b}\n${c.slice(0, 5)}`);
      relay.sendRaw(`${c.slice(5)}\n`);
      await waitFor(() => serverLines(sb).length === 3);
      expect(serverLines(sb)).toEqual([a, b, c]);
    } finally {
      relay.kill();
    }
  }, 60_000);

  it('ends the server stdin when the client stdin ends, and the server exit code is the session result', async () => {
    const sb = makeSandbox({ chrome: false });
    const relay = startRelay(sb, null);
    relay.end();
    expect(await relay.exited).toBe(0);
    expect(readLines(join(sb.root, 'raw.log'))).toContain('STDIN-ENDED');
  }, 60_000);

  it('ends the server when the client stdout fails, and the relay drains', async () => {
    const sb = makeSandbox({ chrome: false });
    const relay = startRelay(sb, null);
    relay.output.emit('error', new Error('write EPIPE'));
    expect(await relay.exited).toBe(0);
    await relay.drained;
    expect(readLines(join(sb.root, 'raw.log'))).toContain('STDIN-ENDED');
  }, 60_000);

  // The client side of the launcher's `run` with native Chrome: its stdio is piped to the test.
  function startRelayedRun(sb: Sandbox, extra: Record<string, string>) {
    const child = spawn(process.execPath, [SCRIPT, 'run'], { cwd: sb.root, env: sandboxEnv(sb, extra), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      err += chunk;
    });
    const exited = new Promise<number | null>((resolveExit) => child.on('exit', (code) => resolveExit(code)));
    return {
      send: (message: unknown) => child.stdin?.write(`${JSON.stringify(message)}\n`),
      end: () => child.stdin?.end(),
      responses: (): Array<Record<string, any>> => out.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line)),
      stderr: () => err,
      exited,
      kill: () => child.kill(),
    };
  }

  it('the launcher run with native Chrome puts the relay between client and server, and closes its page and window at the end only', async () => {
    const sb = makeSandbox({ chrome: true });
    const run = startRelayedRun(sb, { FAKE_MCP_MODE: 'relay' });
    try {
      run.send(newPage(1, { url: 'https://example.com/x' }));
      await waitFor(() => run.responses().length === 1);
      expect(run.responses()[0].result.content[0].text).toBe("navigated page 2 to https://example.com/x\nOpened page 2 in this session's window.");

      run.send(listPages(2));
      await waitFor(() => run.responses().length === 2);
      expect(run.responses()[1].result.content[0].text.endsWith('\nPages opened by this session: 2')).toBe(true);

      run.end();
      expect(await run.exited, run.stderr()).toBe(0);
      // The page of this session, then its window. The window of the other session (OTHER) is not closed.
      expect(closedTargets(sb)).toEqual(['T1', 'W1']);
    } finally {
      run.kill();
    }
  }, 60_000);

  it('takes full out of take_snapshot only when OMC_BROWSER_SNAPSHOT_DELTA is 1', async () => {
    // The arguments of take_snapshot that the server gets, for a run with the given environment.
    const serverArgs = async (extra: Record<string, string>) => {
      const sb = makeSandbox({ chrome: true });
      const run = startRelayedRun(sb, { FAKE_MCP_MODE: 'relay', ...extra });
      try {
        run.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'take_snapshot', arguments: { pageId: 1, full: true } } });
        await waitFor(() => run.responses().length === 1);
        run.end();
        expect(await run.exited, run.stderr()).toBe(0);
        const calls = readLines(join(sb.root, 'calls.log')).map((line) => JSON.parse(line));
        return calls.find((params) => params.name === 'take_snapshot')?.arguments;
      } finally {
        run.kill();
      }
    };
    expect(await serverArgs({ OMC_BROWSER_SNAPSHOT_DELTA: '1' })).toEqual({ pageId: 1 });
    expect(await serverArgs({})).toEqual({ pageId: 1, full: true });
    expect(await serverArgs({ OMC_BROWSER_SNAPSHOT_DELTA: '0' })).toEqual({ pageId: 1, full: true });
  }, 60_000);

  it('adds an Effects list to the answer of an action on a page the session opened, and only while OMC_BROWSER_EFFECTS is 1', async () => {
    // The answer to a click on the page that new_page opened, for a run with the given environment. The click opens a popup of that page.
    const clickAnswer = async (extra: Record<string, string>) => {
      const sb = makeSandbox({ chrome: true });
      const run = startRelayedRun(sb, { FAKE_MCP_MODE: 'relay', FAKE_CHROME_POPUP: '1', FAKE_CLICK_POPUP: '1', ...extra });
      try {
        run.send(newPage(1, { url: 'https://example.com/fx' }));
        await waitFor(() => run.responses().length === 1);
        run.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'click', arguments: { pageId: 2, uid: '1_0' } } });
        await waitFor(() => run.responses().length === 2);
        run.end();
        expect(await run.exited, run.stderr()).toBe(0);
        return run.responses()[1].result.content[0].text;
      } finally {
        run.kill();
      }
    };
    expect(await clickAnswer({ OMC_BROWSER_EFFECTS: '1' })).toBe('click ok\nEffects:\n- Opened a new page: https://popup.test/ (list_pages shows its number)');
    expect(await clickAnswer({})).toBe('click ok');
  }, 60_000);

  it('finds the popups of the session pages and of their popups, and no page with another opener', () => {
    const targets = [
      { targetId: 'W1', type: 'page', url: 'about:blank' },
      { targetId: 'T1', type: 'page', url: 'about:blank#omc-a', openerId: 'W1' },
      { targetId: 'P1', type: 'page', url: 'https://popup.test/', openerId: 'T1' },
      { targetId: 'P2', type: 'page', url: 'https://popup.test/2', openerId: 'P1' },
      { targetId: 'U1', type: 'page', url: 'https://user.test/', openerId: 'OTHER' },
      { targetId: 'X1', type: 'worker', url: '', openerId: 'W1' },
    ];
    expect(popupsOf(targets, ['W1', 'T1'])).toEqual(['P1', 'P2']);
    expect(popupsOf(targets, ['OTHER'])).toEqual(['U1']);
  });

  it('the launcher run waits for a slow list_pages of the server before it answers the new_page', async () => {
    const sb = makeSandbox({ chrome: true });
    const run = startRelayedRun(sb, { FAKE_MCP_MODE: 'relay', FAKE_LIST_DELAY_MS: '6000' });
    try {
      run.send(newPage(1, { url: 'https://example.com/slow' }));
      await waitFor(() => run.responses().length === 1, 30_000);
      expect(run.responses()[0].result.content[0].text).toContain("Opened page 2 in this session's window.");
      run.end();
      expect(await run.exited, run.stderr()).toBe(0);
    } finally {
      run.kill();
    }
  }, 60_000);
  it('drops the late answer of a cancelled navigate_page, so the client gets none', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] }, { FAKE_NAVIGATE_DELAY_MS: '2000', FAKE_LATE_CANCELLED: '1' });
    try {
      relay.send(newPage(83, { url: 'https://example.com/late' }));
      await waitFor(() => serverLines(sb).some((line) => line.includes('"navigate_page"')));
      const cancelledAt = Date.now();
      relay.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 83, reason: 'user' } });
      // The page is closed at once, not when the late answer comes 2 s after the navigate went out.
      await waitFor(() => browser.closed.length === 1, 1_000);
      expect(Date.now() - cancelledAt).toBeLessThan(1_000);
      // The server's answer comes about 2.3 s after the navigate went out, and it is dropped.
      await new Promise((resolveWait) => setTimeout(resolveWait, 2_500));
      expect(relay.clientLines()).toEqual([]);
      expect(browser.closed).toEqual(['T1']);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('does not open the next new_page until the fallback of the one before is answered', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, true);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_NEWPAGE_DELAY_MS: '1000' });
    try {
      relay.send(newPage(84, { url: 'https://example.com/w1' }));
      relay.send(newPage(85, { url: 'https://example.com/w2' }));
      await waitFor(() => serverLines(sb).some((line) => line.includes('"id":84')));
      await new Promise((resolveWait) => setTimeout(resolveWait, 400));
      expect(serverLines(sb).some((line) => line.includes('"id":85'))).toBe(false);
      await waitFor(() => relay.clientLines().length === 2, 30_000);
      const sent = serverMessages(sb).filter((message) => message.method === 'tools/call' && (message.id === 84 || message.id === 85));
      expect(sent.map((message) => message.id)).toEqual([84, 85]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('leaves the page of a cancelled fallback open, since it may be a page of the user, and the queue goes on', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, true);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    // The server opens its page on the call and answers 5 s later; the cancel comes before that answer.
    const relay = startRelay(sb, sessionWindow, { FAKE_SERVER_PAGES: '1', FAKE_NEWPAGE_DELAY_MS: '5000' });
    try {
      relay.send(newPage(86, { url: 'https://example.com/x1' }));
      await waitFor(() => serverLines(sb).some((line) => line.includes('"id":86')));
      await new Promise((resolveWait) => setTimeout(resolveWait, 200));
      relay.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 86, reason: 'user' } });
      relay.send(newPage(87, { url: 'https://example.com/x2' }));
      await waitFor(() => serverLines(sb).some((line) => line.includes('"id":87')), 10_000);
      expect(browser.closed).toEqual([]);
      expect(relay.clientLines()).toEqual([]);
      expect(sessionWindow.tabs).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('ends the server input at once when the client leaves while a fallback waits for its answer', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, true);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] }, { FAKE_SERVER_PAGES: '1', FAKE_NEWPAGE_DELAY_MS: '20000' });
    try {
      relay.send(newPage(89, { url: 'https://example.com/x3' }));
      await waitFor(() => serverLines(sb).some((line) => line.includes('"id":89')));
      relay.end();
      await waitFor(() => readLines(join(sb.root, 'raw.log')).includes('STDIN-ENDED'), 5_000);
      expect(browser.closed).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('does not record the page of a fallback whose answer does not name it', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, true);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_SERVER_PAGES: '1', FAKE_ANSWER_NO_PAGES: '1' });
    try {
      relay.send(newPage(88, { url: 'https://example.com/y' }));
      await waitFor(() => relay.clientLines().length === 1);
      await waitFor(() => browser.listings >= 3);
      expect(relay.clientLines()[0].result.content[0].text).toBe('new_page ok');
      expect(sessionWindow.tabs).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  // The messages the fake server got, parsed; the stdin end marker is left out.
  const serverMessages = (sb: Sandbox): Array<Record<string, any>> => serverLines(sb).map((line) => JSON.parse(line));

  it('keeps the _meta of a new_page in the navigate_page that replaces it', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] });
    try {
      relay.send({ ...newPage(81, { url: 'https://example.com/meta' }), params: { name: 'new_page', arguments: { url: 'https://example.com/meta' }, _meta: { progressToken: 'tok-81' } } });
      await waitFor(() => relay.clientLines().length === 1);
      expect(navigates(sb)).toEqual([{ jsonrpc: '2.0', id: 81, method: 'tools/call', params: { name: 'navigate_page', arguments: { type: 'url', url: 'https://example.com/meta', pageId: 2, timeout: undefined }, _meta: { progressToken: 'tok-81' } } }]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('does not send a new_page that the client cancelled while the page of its failed search was being closed', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false, 800);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_NO_TAG: '1' });
    try {
      relay.send(newPage(80, { url: 'https://example.com/u' }));
      // The search ends after five answers and five seconds; the close of its page is then in progress for 800 ms.
      await waitFor(() => browser.closed.length === 1, 30_000);
      relay.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 80, reason: 'user' } });
      await new Promise((resolveWait) => setTimeout(resolveWait, 1_500));
      expect(serverLines(sb).some((line) => line.includes('"new_page"'))).toBe(false);
      expect(browser.closed).toEqual(['T1']);
      expect(sessionWindow.tabs).toEqual([]);
      expect(relay.clientLines()).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('closes the page of a new_page that the client cancels while its navigate_page is in flight, and sends no answer', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_NAVIGATE_DELAY_MS: '800' });
    try {
      relay.send(newPage(82, { url: 'https://example.com/v' }));
      await waitFor(() => serverLines(sb).some((line) => line.includes('"navigate_page"')));
      relay.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 82, reason: 'user' } });
      await waitFor(() => browser.closed.length === 1);
      await new Promise((resolveWait) => setTimeout(resolveWait, 1_200));
      expect(browser.closed).toEqual(['T1']);
      expect(sessionWindow.tabs).toEqual([]);
      expect(relay.clientLines()).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('drops a call that the client cancelled while it waited behind a new_page, and sends the other waiting calls', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const relay = startRelay(sb, { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] }, { FAKE_LIST_DELAY_MS: '600' });
    try {
      relay.send(newPage(60, { url: 'https://example.com/m' }));
      relay.send({ jsonrpc: '2.0', id: 61, method: 'tools/call', params: { name: 'take_snapshot', arguments: {} } });
      relay.send({ jsonrpc: '2.0', id: 62, method: 'tools/call', params: { name: 'take_snapshot', arguments: {} } });
      relay.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 61, reason: 'user' } });
      await waitFor(() => serverMessages(sb).some((message) => message.id === 62));
      expect(serverMessages(sb).some((message) => message.id === 61)).toBe(false);
      expect(serverMessages(sb).some((message) => message.id === 60 && message.params?.name === 'navigate_page')).toBe(true);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('opens two new_page calls that arrive at once, one after the other, each in the session window', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow);
    try {
      relay.send(newPage(70, { url: 'https://example.com/n1' }));
      relay.send(newPage(71, { url: 'https://example.com/n2' }));
      await waitFor(() => relay.clientLines().length === 2);
      expect(browser.evaluations.map((evaluation) => evaluation.path)).toEqual(['/devtools/page/W1', '/devtools/page/W1']);
      expect(sessionWindow.tabs).toEqual(['T1', 'T2']);
      expect(navigates(sb).map((message) => [message.id, message.params.arguments.pageId])).toEqual([[70, 2], [71, 3]]);
      expect(relay.clientLines().map((line) => line.id)).toEqual([70, 71]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('drops a new_page that waited behind another one when the client ends its input, and ends the server', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_LIST_DELAY_MS: '1000' });
    try {
      relay.send(newPage(72, { url: 'https://example.com/o1' }));
      relay.send(newPage(73, { url: 'https://example.com/o2' }));
      await waitFor(() => serverLines(sb).some((line) => line.includes('"list_pages"')));
      relay.end();
      expect(await relay.exited).toBe(0);
      expect(browser.evaluations).toHaveLength(1);
      expect(serverLines(sb).some((line) => line.includes('"new_page"'))).toBe(false);
      expect(browser.closed).toEqual(['T1']);
      expect(relay.clientLines()).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('opens a new window when the window of the session was closed, and says so on stderr', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, false);
    browser.pages.splice(0, 1);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const relay = startRelay(sb, sessionWindow);
    try {
      relay.send(newPage(74, { url: 'https://example.com/p' }));
      await waitFor(() => relay.clientLines().length === 1);
      expect(errors.some((line) => line.includes('the window of this session was closed'))).toBe(true);
      expect(browser.created).toEqual(['W2']);
      expect(sessionWindow.targetId).toBe('W2');
      expect(browser.evaluations[0].path).toBe('/devtools/page/W2');
      expect(sessionWindow.tabs).toEqual(['T1']);
      expect(navigates(sb).map((message) => message.params.arguments.pageId)).toEqual([2]);
    } finally {
      spy.mockRestore();
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('records the page that the server opens for a new_page the window could not take, when it is the one new page', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, true);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_SERVER_PAGES: '1' });
    try {
      const message = newPage(75, { url: 'https://example.com/q' });
      relay.send(message);
      await waitFor(() => relay.clientLines().length === 1);
      await waitFor(() => sessionWindow.tabs.length === 1);
      expect(serverLines(sb)).toContain(JSON.stringify(message));
      expect(sessionWindow.tabs).toEqual(['S1']);
      expect(relay.clientLines()).toEqual([{ jsonrpc: '2.0', id: 75, result: { content: [{ type: 'text', text: 'new_page ok\n## Pages\n1: https://other.test [selected]\n2: https://example.com/q' }] } }]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('records no page for a fallback new_page that the server opened two pages for', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, true);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_SERVER_PAGES: '2' });
    try {
      relay.send(newPage(77, { url: 'https://example.com/s' }));
      await waitFor(() => relay.clientLines().length === 1);
      // Listings: the window check, the listing before the new_page, and the listing after its answer. The answer is judged on the last.
      await waitFor(() => browser.listings >= 3);
      expect(sessionWindow.tabs).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('records no page for a fallback new_page answered with an error, even when a page of the user appeared meanwhile', async () => {
    const sb = makeSandbox({ chrome: false });
    const browser = await fakeBrowser(sb.root, true);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    const relay = startRelay(sb, sessionWindow, { FAKE_NEWPAGE_ISERROR: '1', FAKE_NEWPAGE_DELAY_MS: '800' });
    try {
      relay.send(newPage(78, { url: 'https://example.com/t' }));
      await waitFor(() => serverLines(sb).some((line) => line.includes('"new_page"')));
      // A page of the user shows up in the browser while the server still works on the new_page.
      appendFileSync(join(sb.root, 'server-pages.log'), 'USER1 https://user.test/\n');
      await waitFor(() => relay.clientLines().length === 1);
      await new Promise((resolveWait) => setTimeout(resolveWait, 300));
      expect(relay.clientLines()[0].result.isError).toBe(true);
      expect(sessionWindow.tabs).toEqual([]);
    } finally {
      relay.kill();
      browser.close();
    }
  }, 60_000);

  it('the launcher closes the popups of the session pages with the session, and leaves a popup of another session', async () => {
    const sb = makeSandbox({ chrome: true });
    const run = startRelayedRun(sb, { FAKE_MCP_MODE: 'relay', FAKE_CHROME_POPUP: '1' });
    try {
      run.send(newPage(1, { url: 'https://example.com/pop' }));
      await waitFor(() => run.responses().length === 1);
      run.end();
      expect(await run.exited, run.stderr()).toBe(0);
      expect(closedTargets(sb)).toEqual(['T1', 'P1', 'W1']);
    } finally {
      run.kill();
    }
  }, 60_000);

  it('the launcher leaves the popups of an attached browser open: the user may be working in them', async () => {
    // The attached browser is the user's: a fake Chrome that this test starts, and the launcher attaches to its endpoint.
    const sb = makeSandbox({ chrome: true });
    const port = await findFreePort();
    const userChrome = spawn(process.execPath, [join(sb.bin, 'chrome'), `--remote-debugging-port=${port}`], {
      env: sandboxEnv(sb, { FAKE_CHROME_POPUP: '1' }),
      stdio: 'ignore',
    });
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          await fetch(`http://127.0.0.1:${port}/json/version`);
          break;
        } catch {
          await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
      }
      writeUserConfig(sb, { browser: { profiles: { att: { mode: 'attach', cdpUrl: `http://127.0.0.1:${port}` } } } });
      const run = startRelayedRun(sb, { OMC_BROWSER_PROFILE: 'att', FAKE_MCP_MODE: 'relay', FAKE_CHROME_POPUP: '1' });
      try {
        run.send(newPage(1, { url: 'https://example.com/pop' }));
        await waitFor(() => run.responses().length === 1);
        run.end();
        expect(await run.exited, run.stderr()).toBe(0);
        // The session's own page and window are closed; the popup of its page is not.
        expect(closedTargets(sb)).toEqual(['T1', 'W1']);
      } finally {
        run.kill();
      }
    } finally {
      userChrome.kill();
    }
  }, 60_000);

  it('a SIGTERM to the launcher ends the server input too: a server that ignores the signal still ends', async () => {
    const sb = makeSandbox({ chrome: true });
    const run = startRelayedRun(sb, { FAKE_MCP_MODE: 'relay', FAKE_MCP_IGNORE_TERM: '1' });
    try {
      run.send(listPages(1));
      await waitFor(() => run.responses().length === 1);
      run.kill();
      const outcome = await Promise.race([run.exited, new Promise((resolveWait) => setTimeout(() => resolveWait('hung'), 15_000))]);
      expect(outcome, run.stderr()).toBe(0);
      expect(closedTargets(sb)).toEqual(['W1']);
    } finally {
      run.kill();
    }
  }, 60_000);
});

describe('browser relay when the MCP server exits', () => {
  it('ends the session when the server exits while a new_page waits for the browser', async () => {
    // A browser that accepts connections and never answers, until the test drops them.
    const sockets = new Set<Socket>();
    const browser = createNetServer((socket) => { socket.on('error', () => {}); sockets.add(socket); });
    await new Promise<void>((done) => browser.listen(0, '127.0.0.1', () => done()));
    const { port } = browser.address() as AddressInfo;
    const input = new PassThrough();
    const server = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    try {
      const relay = relayStdio({
        server: server as never, input: input as never, output: new PassThrough() as never,
        sessionWindow: { wsUrl: `ws://127.0.0.1:${port}/devtools/browser/x`, targetId: 'T', tabs: [] } as never,
      });
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'new_page', arguments: { url: 'https://example.com/' } } })}\n`);
      await waitFor(() => sockets.size > 0);
      server.emit('close', 0);
      browser.close();
      for (const socket of sockets) socket.destroy();
      const ended = await Promise.race([
        relay.drained.then(() => true),
        new Promise<boolean>((done) => { setTimeout(() => done(false), 3000); }),
      ]);
      expect(ended).toBe(true);
    } finally {
      input.end();
      browser.close();
      for (const socket of sockets) socket.destroy();
    }
  });
});

describe('snap Firefox detection', () => {
  it('takes a path under /snap/ and a shell script that starts the Snap for a Snap Firefox, and not a plain script', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-snap-'));
    try {
      const wrapper = join(dir, 'firefox');
      writeFileSync(wrapper, '#!/bin/sh\nexec /snap/bin/firefox "$@"\n');
      const plain = join(dir, 'plain');
      writeFileSync(plain, '#!/bin/sh\necho hello\n');
      expect(isSnapFirefox('/snap/bin/firefox')).toBe(true);
      expect(isSnapFirefox(wrapper)).toBe(true);
      expect(isSnapFirefox(plain)).toBe(false);
      expect(isSnapFirefox(join(dir, 'missing'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('browser skill', () => {
  it('runs the launcher through CLAUDE_PLUGIN_ROOT, as the other plugin skills do', () => {
    const skill = readFileSync(join(REPO, 'skills', 'browser', 'SKILL.md'), 'utf8');
    expect(skill).not.toMatch(/node scripts\/browser-mcp\.mjs/);
    expect(skill).not.toMatch(/`scripts\/browser-mcp\.mjs/);
    expect(skill).toContain('"${CLAUDE_PLUGIN_ROOT}/scripts/browser-mcp.mjs"');
  });

  it('names the Playwright Firefox install command, says an installed Firefox does not work, and lists Opera among the browsers', () => {
    const skill = readFileSync(join(REPO, 'skills', 'browser', 'SKILL.md'), 'utf8');
    expect(skill).toContain('install-browser firefox');
    expect(skill).toContain('does not work');
    expect(skill).toContain('Opera');
  });

  it('documents the drivers, the default one, and the dialog tool of each', () => {
    const skill = readFileSync(join(REPO, 'skills', 'browser', 'SKILL.md'), 'utf8');
    expect(skill).toContain('## Drivers');
    expect(skill).toContain('`native` (default)');
    expect(skill).toContain('`handle_dialog`');
    expect(skill).toContain('`accept_dialog`');
    expect(skill).toContain('`dismiss_dialog`');
    expect(skill).toContain('`browser_handle_dialog`');
  });

  it('says all sessions of a Firefox profile share one Firefox, that ending a session closes only its tabs, and that logging out logs out every session', () => {
    const skill = readFileSync(join(REPO, 'skills', 'browser', 'SKILL.md'), 'utf8');
    expect(skill).toContain('All sessions of a Firefox profile share one Firefox and its logins.');
    expect(skill).toContain('Ending a session closes only the tabs of that session.');
    expect(skill).toContain('Do not log out of a site unless the task asks for it: it logs out every session.');
    expect(skill).not.toContain('.sessions');
    const reference = readFileSync(join(REPO, 'skills', 'browser', 'reference.md'), 'utf8');
    expect(reference).not.toContain('.sessions');
    expect(reference).toContain('Windows and macOS');
    const description = /^description: (.*)$/m.exec(skill)?.[1] ?? '';
    expect(description).not.toMatch(/Playwright/);
  });

  it('says each native Chrome session gets its own window, new_page opens there, and the agent works only in pages it opened and closes no others', () => {
    const skill = readFileSync(join(REPO, 'skills', 'browser', 'SKILL.md'), 'utf8');
    expect(skill).toContain('its own window');
    expect(skill).toContain('`new_page` opens there');
    expect(skill).toContain('work only in pages it opened');
    expect(skill).toContain('close no others');
  });

  it('needs no npm package on Node.js 22 and does not ask a plugin user to install ws', () => {
    const skill = readFileSync(join(REPO, 'skills', 'browser', 'SKILL.md'), 'utf8');
    expect(skill).toContain('Node.js 22 or newer');
    expect(skill).not.toMatch(/`ws`/);
    expect(skill).not.toMatch(/Install `ws`/);
  });
});

// Starts a live launcher session and keeps the launcher's stderr. An unexpected end closes the MCP connection with only
// "Connection closed", so the thrown error carries the launcher's stderr, which names the reason it exited.
function connectLive(env: Record<string, string>, name: string) {
  const client = new Client({ name, version: '0.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [SCRIPT, 'run'], env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer | string) => {
    stderr = (stderr + String(chunk)).slice(-8000);
  });
  const withStderr = (error: unknown): Error => {
    const message = error instanceof Error ? error.message : String(error);
    return new Error(`${message}\nlauncher stderr:\n${stderr || '(empty)'}`, { cause: error });
  };
  return {
    async start(): Promise<void> {
      try {
        await client.connect(transport);
      } catch (error) {
        throw withStderr(error);
      }
    },
    async callTool(params: Parameters<Client['callTool']>[0]) {
      try {
        return await client.callTool(params);
      } catch (error) {
        throw withStderr(error);
      }
    },
    async close(): Promise<void> {
      try {
        await client.close();
      } catch (error) {
        throw withStderr(error);
      }
    },
  };
}

describe.runIf(Boolean(process.env.CHROME_PATH) && NODE_22_OR_NEWER)('live browser (CHROME_PATH set)', () => {
  it('two sessions of one profile share one Chrome and its tab, as the skill says', async () => {
    const sb = makeSandbox({ chrome: false });
    // The live checks below use Playwright tool names, so this profile is declared with the playwright driver.
    writeUserConfig(sb, { browser: { profiles: { omc: { driver: 'playwright' } } } });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: sb.home,
      OMC_STATE_DIR: sb.state,
      CHROME_PATH: process.env.CHROME_PATH ?? '',
    };
    const connect = async () => {
      const session = connectLive(env, 'omc-browser-live-test');
      await session.start();
      return session;
    };

    const first = await connect();
    let chromePid = 0;
    try {
      await first.callTool({ name: 'browser_navigate', arguments: { url: 'data:text/html,<p>omc-live-one</p>' } });
      expect(textOf(await first.callTool({ name: 'browser_snapshot', arguments: {} }))).toContain('omc-live-one');
      chromePid = stateFile(sb).chromePid;

      const second = await connect();
      try {
        await second.callTool({ name: 'browser_navigate', arguments: { url: 'data:text/html,<p>omc-live-two</p>' } });
        expect(textOf(await second.callTool({ name: 'browser_snapshot', arguments: {} }))).toContain('omc-live-two');
        // Both sessions reached the one Chrome that the first session started.
        expect(stateFile(sb).chromePid).toBe(chromePid);
        // The tab is shared (SKILL.md, Safety), so the first session now sees the page the second one opened.
        expect(textOf(await first.callTool({ name: 'browser_snapshot', arguments: {} }))).toContain('omc-live-two');
      } finally {
        await second.close();
      }
      expect(isAlive(chromePid)).toBe(true);
    } finally {
      await first.close();
    }
    // The last session's exit stops the Chrome it shared.
    await waitFor(() => !isAlive(chromePid));
  }, 180_000);
});

// The DevTools commands of a browser endpoint, one socket for all of them. The live tests read the windows and pages through it.
function browserCommands(url: string): { send: (method: string, params?: Record<string, unknown>) => Promise<any>; close: () => void } {
  const socket = new WebSocket(url);
  let seq = 0;
  const waiting = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void }>();
  socket.on('message', (data) => {
    const message = JSON.parse(String(data));
    const pending = waiting.get(message.id);
    if (pending === undefined) return;
    waiting.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message));
    else pending.resolve(message.result ?? {});
  });
  const opened = new Promise<void>((resolveOpen, rejectOpen) => {
    socket.once('open', () => resolveOpen());
    socket.once('error', rejectOpen);
  });
  return {
    send: async (method, params = {}) => {
      await opened;
      const id = ++seq;
      return new Promise((resolveSend, rejectSend) => {
        waiting.set(id, { resolve: resolveSend, reject: rejectSend });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    close: () => socket.close(),
  };
}

describe.runIf(Boolean(process.env.CHROME_PATH) && NODE_22_OR_NEWER)('live browser, native driver (CHROME_PATH set)', () => {
  it('a session opens its page in its own window, and a second session gets a window of its own', async () => {
    const sb = makeSandbox({ chrome: false });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: sb.home,
      OMC_STATE_DIR: sb.state,
      CHROME_PATH: process.env.CHROME_PATH ?? '',
    };
    const connect = async () => {
      const session = connectLive(env, 'omc-browser-live-native');
      await session.start();
      return session;
    };

    const first = await connect();
    const cdp = browserCommands(stateFile(sb).webSocketDebuggerUrl);
    try {
      const pages = async (): Promise<Array<{ targetId: string; url: string }>> =>
        (await cdp.send('Target.getTargets')).targetInfos.filter((target: { type: string }) => target.type === 'page');
      const windowOf = async (targetId: string): Promise<number> => (await cdp.send('Browser.getWindowForTarget', { targetId })).windowId;
      // The URLs of the pages in one window, sorted.
      const windowPages = async (windowId: number): Promise<string[]> => {
        const urls: string[] = [];
        for (const page of await pages()) if ((await windowOf(page.targetId)) === windowId) urls.push(page.url);
        return urls.sort();
      };

      // A window of the user, which no session may touch.
      const userWindow = (await cdp.send('Target.createTarget', { url: 'data:text/html,omc-user', newWindow: true })).targetId;
      const userWindowId = await windowOf(userWindow);

      const openedOne = textOf(await first.callTool({ name: 'new_page', arguments: { url: 'data:text/html,omc-native-one' } }));
      expect(openedOne).toContain('Opened page');
      const pageOne = (await pages()).find((page) => page.url.includes('omc-native-one'));
      expect(pageOne).toBeDefined();
      // The page is in the session's window, which holds the session's start page and this page, and nothing of the user.
      const windowOne = await windowOf(pageOne!.targetId);
      expect(windowOne).not.toBe(userWindowId);
      expect(await windowPages(windowOne)).toEqual(['about:blank', 'data:text/html,omc-native-one']);
      expect(textOf(await first.callTool({ name: 'list_pages', arguments: {} }))).toContain('omc-native-one');

      // A second session: its window is the one new page target of the browser (about:blank), and its page goes into that window.
      const before = (await pages()).map((page) => page.targetId);
      const second = await connect();
      try {
        const newWindows = (await pages()).filter((page) => !before.includes(page.targetId) && page.url === 'about:blank');
        expect(newWindows).toHaveLength(1);
        const windowTwo = await windowOf(newWindows[0].targetId);
        expect(windowTwo).not.toBe(windowOne);
        expect(textOf(await second.callTool({ name: 'new_page', arguments: { url: 'data:text/html,omc-native-two' } }))).toContain('Opened page');
        const pageTwo = (await pages()).find((page) => page.url.includes('omc-native-two'));
        expect(await windowOf(pageTwo!.targetId)).toBe(windowTwo);
        expect(await windowPages(windowTwo)).toEqual(['about:blank', 'data:text/html,omc-native-two']);
        // list_pages shows every page of the browser; the footer names only the pages this session opened, and that is the one page here.
        const listed = textOf(await second.callTool({ name: 'list_pages', arguments: {} }));
        const pageTwoNumber = /^\s*(\d+): data:text\/html,omc-native-two/m.exec(listed)?.[1];
        expect(pageTwoNumber).toBeDefined();
        expect(listed.endsWith(`Pages opened by this session: ${pageTwoNumber}`)).toBe(true);
      } finally {
        await second.close();
      }
      // The second session's exit closes its own page and window: the first session's page and the user's window stay.
      for (let attempt = 0; attempt < 100 && (await pages()).some((page) => page.url.includes('omc-native-two')); attempt++) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      expect((await pages()).some((page) => page.url.includes('omc-native-two'))).toBe(false);
      expect((await pages()).some((page) => page.url.includes('omc-native-one'))).toBe(true);
      expect((await pages()).some((page) => page.url.includes('omc-user'))).toBe(true);
      expect(textOf(await first.callTool({ name: 'list_pages', arguments: {} }))).toContain('omc-native-one');
      await cdp.send('Target.closeTarget', { targetId: userWindow });
    } finally {
      cdp.close();
      await first.close();
    }
  }, 180_000);
});

describe('omc.jsonc parsing', () => {
  it('reads omc.jsonc with comments, trailing commas and comment-like text inside strings', async () => {
    const profiles = await loadBrowserProfiles(`// header
{
  /* block comment */
  "browser": {
    "profiles": {
      "work": {
        "headless": false, // comment, with a comma
        "allowedOrigins": ["https://example.com//a,]"],
      },
    },
  },
}`);
    expect(profiles.get('work')).toMatchObject({
      headless: false,
      allowedOrigins: ['https://example.com//a,]'],
    });
  });

  it('keeps // inside a string that holds an escaped quote', async () => {
    const text = JSON.stringify({ browser: { profiles: { work: { allowedOrigins: ['https://a.com/"//x'] } } } });
    expect((await loadBrowserProfiles(text)).get('work')?.allowedOrigins).toEqual(['https://a.com/"//x']);
  });

  it('strips a leading byte order mark', async () => {
    const text = `\uFEFF${JSON.stringify({ browser: { profiles: { work: { headless: false } } } })}`;
    expect((await loadBrowserProfiles(text)).get('work')?.headless).toBe(false);
  });

  it('reads CRLF line endings', async () => {
    const text = '// header\r\n{\r\n  "browser": {\r\n    "profiles": {\r\n      "work": { "headless": false } // note\r\n    }\r\n  }\r\n}\r\n';
    expect((await loadBrowserProfiles(text)).get('work')?.headless).toBe(false);
  });

  it('rejects an unterminated block comment and broken JSON with the JSONC message', async () => {
    await expect(loadBrowserProfiles('{ "browser": {} /* never closed')).rejects.toThrow('browser config is not valid JSONC');
    await expect(loadBrowserProfiles('{"browser": ')).rejects.toThrow('browser config is not valid JSONC');
  });
});

// Preloaded into the launcher and its children: /proc reads fail and the platform reads as macOS, so start times come from ps.
const NO_PROC_PRELOAD = `
const fs = require('fs');
const Module = require('module');
Object.defineProperty(process, 'platform', { value: 'darwin' });
const readFileSyncReal = fs.readFileSync;
fs.readFileSync = function readFileSync(file, ...rest) {
  if (String(file).startsWith('/proc/')) throw Object.assign(new Error('ENOENT: no such file or directory, open ' + file), { code: 'ENOENT' });
  return readFileSyncReal.call(this, file, ...rest);
};
Module.syncBuiltinESMExports();
`;

const PS = spawnSync('/bin/sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout?.trim() || undefined;

describe.runIf(NODE_22_OR_NEWER && process.platform !== 'win32')('browser launcher start identity', () => {
  const profile = { name: 'omc', mode: 'managed', headless: true, dialogPolicy: 'must_respond', allowedOrigins: [] };

  function recordManagedState(sb: Sandbox, chromePid: number, chromeStart: string): void {
    mkdirSync(browserStateDir(sb), { recursive: true });
    writeFileSync(join(browserStateDir(sb), 'omc.json'), JSON.stringify({
      chromePid,
      chromeStart,
      port: 1,
      webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/old',
      startedAt: new Date().toISOString(),
    }));
  }

  it.runIf(PS !== undefined)('without /proc the start identity comes from ps: two sessions share one Chrome and the last one stops it', async () => {
    const sb = makeSandbox({ chrome: true });
    symlinkSync(PS as string, join(sb.bin, 'ps'));
    const preload = join(sb.root, 'no-proc.cjs');
    writeFileSync(preload, NO_PROC_PRELOAD);
    const extra = { NODE_OPTIONS: `--require "${preload}"` };
    const first = startSession(sb, { ...extra, FAKE_NPX_ID: 'p1', FAKE_NPX_RELEASE: join(sb.root, 'release-1') });
    await waitFor(() => existsSync(join(sb.root, 'npx-p1.json')));
    const second = startSession(sb, { ...extra, FAKE_NPX_ID: 'p2', FAKE_NPX_RELEASE: join(sb.root, 'release-2') });
    await waitFor(() => existsSync(join(sb.root, 'npx-p2.json')));

    expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);
    const chromePid = stateFile(sb).chromePid;

    writeFileSync(join(sb.root, 'release-1'), '');
    expect(await first.done).toBe(0);
    expect(isAlive(chromePid)).toBe(true);

    writeFileSync(join(sb.root, 'release-2'), '');
    expect(await second.done).toBe(0);
    await waitFor(() => !isAlive(chromePid));
  }, 90_000);

  it('releasing the last lease does not signal a recorded pid with another start identity', async () => {
    const sb = makeSandbox({ chrome: true });
    vi.stubEnv('HOME', sb.home);
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
    const pid = bystander.pid ?? 0;
    try {
      recordManagedState(sb, pid, 'not-the-recorded-start');
      const kill = vi.spyOn(process, 'kill');
      try {
        await releaseBrowser({ profile, ownerPid: process.pid });
        expect(kill).not.toHaveBeenCalledWith(pid, 'SIGTERM');
      } finally {
        kill.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
      bystander.kill();
    }
  }, 60_000);

  it('a release whose identity probe fails keeps the Chrome and its state; the next run reuses that Chrome', async () => {
    const sb = makeSandbox({ chrome: true });
    // The profile directory and the state live under the home directory the sandbox names.
    vi.stubEnv('HOME', sb.home);
    vi.stubEnv('NODE_ENV', 'test');
    let chromePid = 0;
    try {
      ({ chromePid } = await acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb) }));
      expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);

      // The start-identity probe of the recorded pid returns null at release (the test hook of state-lock.mjs).
      vi.stubEnv('OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID', String(chromePid));
      const kill = vi.spyOn(process, 'kill');
      try {
        expect(await releaseBrowser({ profile, ownerPid: process.pid })).toEqual({
          stopped: false,
          unstoppedPid: chromePid,
          unstoppedFile: join(browserStateDir(sb), 'omc.json'),
        });
        expect(kill).not.toHaveBeenCalledWith(chromePid, 'SIGTERM');
      } finally {
        kill.mockRestore();
      }
      expect(isAlive(chromePid)).toBe(true);
      expect(existsSync(join(browserStateDir(sb), 'omc.json'))).toBe(true);

      // The probe works again: the next run recognises the recorded Chrome and does not start a second one.
      vi.stubEnv('OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID', '');
      const again = await acquireBrowser({ profile, ownerPid: process.pid, env: sandboxEnv(sb) });
      expect(again.chromePid).toBe(chromePid);
      expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);

      expect((await releaseBrowser({ profile, ownerPid: process.pid })).stopped).toBe(true);
      await waitFor(() => !isAlive(chromePid));
      expect(existsSync(join(browserStateDir(sb), 'omc.json'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      if (chromePid) {
        try {
          process.kill(chromePid, 'SIGTERM');
        } catch {
          // Already gone.
        }
      }
    }
  }, 90_000);

  it('a recorded Chrome whose start identity cannot be read and whose endpoint does not answer fails the run: it is neither signalled nor replaced', () => {
    const sb = makeSandbox({ chrome: true });
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
    const pid = bystander.pid ?? 0;
    try {
      // Port 1 answers nothing, so the recorded endpoint is unreachable. The identity probe of this pid returns null (the test hook of state-lock.mjs).
      recordManagedState(sb, pid, 'recorded-start');
      const result = launcher(sb, ['run'], {
        FAKE_NPX_ID: 'un',
        NODE_ENV: 'test',
        OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID: String(pid),
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Chrome ${pid} of browser profile omc has no readable start identity and does not answer on port 1`);
      expect(result.stderr).toContain('is kept');
      expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(0);
      expect(isAlive(pid)).toBe(true);
      expect(stateFile(sb).chromePid).toBe(pid);
    } finally {
      bystander.kill();
    }
  }, 60_000);

  it('a Chrome started without a readable start identity is stopped and the run fails, so no state is recorded', async () => {
    const sb = makeSandbox({ chrome: true });
    // Without /proc and without ps on the PATH, the start identity of the new Chrome cannot be read.
    const preload = join(sb.root, 'no-proc.cjs');
    writeFileSync(preload, NO_PROC_PRELOAD);
    const result = launcher(sb, ['run'], { FAKE_NPX_ID: 'st', NODE_OPTIONS: `--require "${preload}"` });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('cannot read the start identity of the new Chrome');
    expect(result.stderr).toContain('it was stopped and not recorded');
    expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);
    expect(existsSync(join(browserStateDir(sb), 'omc.json'))).toBe(false);
    // The stopped Chrome no longer answers on the DevTools port it was started with.
    const argv = JSON.parse(readFileSync(join(sb.root, 'chrome-argv.json'), 'utf8')) as string[];
    const port = Number(argv.find((arg) => arg.startsWith('--remote-debugging-port='))?.split('=')[1]);
    const answers = async (): Promise<boolean> => {
      try {
        await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(500) });
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 20_000;
    while (await answers()) {
      if (Date.now() > deadline) throw new Error(`Chrome on port ${port} still answers after the run failed`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  }, 90_000);
});
