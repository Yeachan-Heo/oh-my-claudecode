/**
 * Controlled browser launcher: scripts/browser-mcp.mjs and its lib modules.
 *
 * chrome, npx and claude are fake scripts on a temporary PATH. HOME and
 * OMC_STATE_DIR point into the same temporary sandbox, so the real ~/.omc and
 * ~/.claude are never read or written. The live test runs only when CHROME_PATH
 * names a real Chrome or Chromium binary.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  buildPlaywrightArgs,
  findFreePort,
  loadBrowserProfiles,
  parseCdpUrl,
  PLAYWRIGHT_MCP_VERSION,
  redactUrl,
  resolveExecutable,
} from '../../scripts/lib/browser-profiles.mjs';
import { startDialogGuard } from '../../scripts/lib/browser-dialog-guard.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO, 'scripts', 'browser-mcp.mjs');
const NODE_SHEBANG = `#!${process.execPath}\n`;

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

  if (options.chrome) {
    // Fake Chrome: records its argv and start count, serves /json/version on the requested port.
    writeExecutable(join(bin, 'chrome'), `
const fs = require('fs');
const http = require('http');
const path = require('path');
const argv = process.argv.slice(2);
const root = process.env.FAKE_ROOT;
const port = Number(argv.find((a) => a.startsWith('--remote-debugging-port=')).split('=')[1]);
fs.appendFileSync(path.join(root, 'chrome-starts.log'), JSON.stringify(argv) + '\\n');
fs.writeFileSync(path.join(root, 'chrome-argv.json'), JSON.stringify(argv));
fs.writeFileSync(path.join(root, 'chrome-pid.txt'), String(process.pid));
const server = http.createServer((req, res) => {
  if (req.url === '/json/version') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fake' }));
  } else {
    res.statusCode = 404;
    res.end();
  }
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`);
  }

  // Fake npx: records its argv under FAKE_NPX_ID; exits at once, or when FAKE_NPX_RELEASE appears.
  writeExecutable(join(bin, 'npx'), `
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.env.FAKE_ROOT, 'npx-' + process.env.FAKE_NPX_ID + '.json'), JSON.stringify(process.argv.slice(2)));
const release = process.env.FAKE_NPX_RELEASE;
if (!release) process.exit(0);
const timer = setInterval(() => { if (fs.existsSync(release)) process.exit(0); }, 50);
`);

  // Fake claude: records every call.
  writeExecutable(join(bin, 'claude'), `
const fs = require('fs');
const path = require('path');
fs.appendFileSync(path.join(process.env.FAKE_ROOT, 'claude-calls.log'), JSON.stringify(process.argv.slice(2)) + '\\n');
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

function readLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line.length > 0);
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
    return true;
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

  it('masks token query values', () => {
    expect(redactUrl('http://h:9222/json?token=SECRET&x=1')).toBe('http://h:9222/json?token=***&x=1');
  });

  it('resolves CHROME_PATH before PATH names and reports a missing binary', () => {
    const sb = makeSandbox({ chrome: true });
    expect(resolveExecutable({ env: { CHROME_PATH: join(sb.bin, 'chrome'), PATH: '' }, platform: 'linux' })).toBe(join(sb.bin, 'chrome'));
    expect(resolveExecutable({ env: { CHROME_PATH: join(sb.bin, 'absent'), PATH: sb.bin }, platform: 'linux' })).toBeNull();
    writeExecutable(join(sb.bin, 'chromium'), '');
    expect(resolveExecutable({ env: { PATH: sb.bin }, platform: 'linux' })).toBe(join(sb.bin, 'chromium'));
  });

  it('rejects a profile with an unknown mode', async () => {
    await expect(loadBrowserProfiles(JSON.stringify({ browser: { profiles: { x: { mode: 'remote' } } } }))).rejects.toThrow(/mode/);
  });
});

describe('launcher run, enable, disable, doctor', () => {
  it('run starts Chrome with its own data dir and passes the /json/version endpoint to npx', () => {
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
      `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`,
      '--cdp-endpoint',
      `ws://127.0.0.1:${port}/devtools/browser/fake`,
    ]);
  }, 60_000);

  it('enable registers the launcher as user-scope MCP server omc-browser; disable removes it', () => {
    const sb = makeSandbox({ chrome: true });
    expect(launcher(sb, ['enable']).status).toBe(0);
    expect(launcher(sb, ['disable']).status).toBe(0);
    const calls = readLines(join(sb.root, 'claude-calls.log')).map((line) => JSON.parse(line));
    expect(calls).toEqual([
      ['mcp', 'add', '--scope', 'user', 'omc-browser', '--', 'node', SCRIPT, 'run'],
      ['mcp', 'remove', 'omc-browser'],
    ]);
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

  it('doctor exits 1 and names chrome when no browser is installed', () => {
    const sb = makeSandbox({ chrome: false });
    const result = spawnSync(process.execPath, [SCRIPT, 'doctor'], {
      cwd: sb.root,
      env: { PATH: sb.bin, HOME: sb.home, FAKE_ROOT: sb.root, OMC_STATE_DIR: sb.state },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toMatch(/chrome/);
  });

  it('doctor exits 0 with a Chrome binary and warns about X11 for a windowed profile', () => {
    const sb = makeSandbox({ chrome: true });
    mkdirSync(join(sb.root, '.claude'), { recursive: true });
    writeFileSync(join(sb.root, '.claude', 'omc.jsonc'), JSON.stringify({ browser: { profiles: { omc: { headless: false } } } }));
    const result = launcher(sb, ['doctor'], { XDG_SESSION_TYPE: 'x11' });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/X11/);
  });

  it('doctor masks the token of an attach endpoint declared in the user config', () => {
    const sb = makeSandbox({ chrome: true });
    writeUserConfig(sb, { browser: { profiles: { remote: { mode: 'attach', cdpUrl: 'http://127.0.0.1:1/?token=SECRET' } } } });
    const result = launcher(sb, ['doctor', '--profile', 'remote']);
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('token=***');
    expect(`${result.stdout}${result.stderr}`).not.toContain('SECRET');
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
          socket.send(JSON.stringify({ id: message.id, result: {} }));
          socket.send(JSON.stringify({
            method: 'Target.attachedToTarget',
            params: { sessionId: 'S1', targetInfo: { type: 'page', targetId: 'T1' }, waitingForDebuggerOnStart: false },
          }));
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

  it('must_respond rejects the dialog with accept:false after 300 s without an answer', async () => {
    received = [];
    const clock = timersFake();
    const guard = await startDialogGuard({ wsUrl, policy: 'must_respond', schedule: clock.schedule });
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
    const guard = await startDialogGuard({ wsUrl, policy: 'must_respond', schedule: clock.schedule });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));

    serverSend({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'confirm', message: 'y', url: 'https://a.com' } });
    await waitFor(() => clock.timers.length === 1);
    serverSend({ method: 'Page.javascriptDialogClosed', sessionId: 'S1', params: { result: true } });
    await waitFor(() => clock.timers[0].cancelled);

    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    expect(received.some((m) => m.method === 'Page.handleJavaScriptDialog')).toBe(false);
    await guard.close();
  });

  it('auto_accept accepts the dialog at once', async () => {
    received = [];
    const clock = timersFake();
    const guard = await startDialogGuard({ wsUrl, policy: 'auto_accept', schedule: clock.schedule });
    await waitFor(() => received.some((m) => m.method === 'Page.enable'));

    serverSend({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'alert', message: 'z', url: 'https://a.com' } });
    await waitFor(() => received.some((m) => m.method === 'Page.handleJavaScriptDialog'));
    expect(received.find((m) => m.method === 'Page.handleJavaScriptDialog')?.params).toEqual({ accept: true });
    expect(clock.timers).toHaveLength(0);
    await guard.close();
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
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const calls = readLines(join(sb.root, 'claude-calls.log')).map((line) => JSON.parse(line));
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 7)).toEqual(['mcp', 'add', '--scope', 'user', 'omc-browser', '--', 'node']);
    expect(calls[0][8]).toBe('run');
  }, 60_000);

  it('the dialog guard imports without packages and names the missing ws package when it starts', () => {
    const imported = runWithoutPackages('browser-dialog-guard.mjs', '');
    expect(imported.status, `${imported.stdout}${imported.stderr}`).toBe(0);
    const result = runWithoutPackages(
      'browser-dialog-guard.mjs',
      'await m.startDialogGuard({ wsUrl: "ws://127.0.0.1:1/devtools/browser/x" });',
    );
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('omc-browser: missing npm package "ws"');
  }, 60_000);

  it('the profile loader imports without packages and names the missing jsonc-parser package when it reads a config', () => {
    const imported = runWithoutPackages('browser-profiles.mjs', '');
    expect(imported.status, `${imported.stdout}${imported.stderr}`).toBe(0);
    const result = runWithoutPackages('browser-profiles.mjs', 'await m.loadBrowserProfiles("{}");');
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('omc-browser: missing npm package "jsonc-parser"');
  }, 60_000);
});

describe('browser skill', () => {
  it('runs the launcher through CLAUDE_PLUGIN_ROOT, as the other plugin skills do', () => {
    const skill = readFileSync(join(REPO, 'skills', 'browser', 'SKILL.md'), 'utf8');
    expect(skill).not.toMatch(/node scripts\/browser-mcp\.mjs/);
    expect(skill).not.toMatch(/`scripts\/browser-mcp\.mjs/);
    expect(skill).toContain('"${CLAUDE_PLUGIN_ROOT}/scripts/browser-mcp.mjs"');
  });
});

describe.runIf(Boolean(process.env.CHROME_PATH))('live browser (CHROME_PATH set)', () => {
  it('snapshots a data: page and keeps a second session on its own tab', async () => {
    const sb = makeSandbox({ chrome: false });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: sb.home,
      OMC_STATE_DIR: sb.state,
      CHROME_PATH: process.env.CHROME_PATH ?? '',
    };
    const connect = async (): Promise<Client> => {
      const client = new Client({ name: 'omc-browser-live-test', version: '0.0.0' });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [SCRIPT, 'run'], env, stderr: 'ignore' }));
      return client;
    };

    const first = await connect();
    try {
      await first.callTool({ name: 'browser_navigate', arguments: { url: 'data:text/html,<p>omc-live-one</p>' } });
      expect(textOf(await first.callTool({ name: 'browser_snapshot', arguments: {} }))).toContain('omc-live-one');

      const second = await connect();
      try {
        await second.callTool({ name: 'browser_navigate', arguments: { url: 'data:text/html,<p>omc-live-two</p>' } });
        const secondSnapshot = textOf(await second.callTool({ name: 'browser_snapshot', arguments: {} }));
        expect(secondSnapshot).toContain('omc-live-two');
        expect(secondSnapshot).not.toContain('omc-live-one');
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  }, 180_000);
});
