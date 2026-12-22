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
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  browserDataDir,
  buildPlaywrightArgs,
  findFreePort,
  loadBrowserProfiles,
  parseCdpUrl,
  PLAYWRIGHT_MCP_VERSION,
  redactUrl,
  resolveExecutable,
} from '../../scripts/lib/browser-profiles.mjs';
import { startDialogGuard } from '../../scripts/lib/browser-dialog-guard.mjs';
import { acquireBrowser, releaseBrowser } from '../../scripts/lib/browser-session.mjs';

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

// Sandboxes write OMC state, so they live under the home directory and are removed after the file.
const sandboxRoots: string[] = [];

afterAll(() => {
  for (const root of sandboxRoots) rmSync(root, { recursive: true, force: true });
});

// The `ps` of this host. The no-/proc test links it into its sandbox PATH, because the macOS start-time probe runs ps.
const PS = spawnSync('/bin/sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim() || undefined;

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

function makeSandbox(options: { chrome: boolean }): Sandbox {
  const root = mkdtempSync(join(homedir(), 'omc-browser-test-'));
  sandboxRoots.push(root);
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

// A long-lived `run` session. The sh wrapper gives every session its own parent pid, which its lease records.
function startSession(sb: Sandbox, extra: Record<string, string>) {
  const child = spawn('/bin/sh', ['-c', '"$0" "$@"; exit $?', process.execPath, SCRIPT, 'run'], {
    cwd: sb.root,
    env: sandboxEnv(sb, extra),
    stdio: 'ignore',
  });
  const done = new Promise<number | null>((resolveDone) => child.on('exit', (code) => resolveDone(code)));
  return { child, done };
}

// Two `run` sessions on one profile share one Chrome, which stops with the last lease.
async function sharesOneChrome(sb: Sandbox, extra: Record<string, string>): Promise<void> {
  const first = startSession(sb, { ...extra, FAKE_NPX_ID: 'd1', FAKE_NPX_RELEASE: join(sb.root, 'release-1') });
  await waitFor(() => existsSync(join(sb.root, 'npx-d1.json')));
  const second = startSession(sb, { ...extra, FAKE_NPX_ID: 'd2', FAKE_NPX_RELEASE: join(sb.root, 'release-2') });
  await waitFor(() => existsSync(join(sb.root, 'npx-d2.json')));

  expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);
  const chromePid = stateFile(sb).chromePid;

  writeFileSync(join(sb.root, 'release-1'), '');
  expect(await first.done).toBe(0);
  expect(isAlive(chromePid)).toBe(true);

  writeFileSync(join(sb.root, 'release-2'), '');
  expect(await second.done).toBe(0);
  await waitFor(() => !isAlive(chromePid));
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

function stateFile(sb: Sandbox, profile = 'omc'): { chromePid: number; webSocketDebuggerUrl: string } {
  const path = join(sb.state, 'non-git', 'state', 'browser', `${profile}.json`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

// Records a managed Chrome as an earlier run would have. Port 1 answers nothing, so a reuse attempt through it fails.
function recordManagedState(sb: Sandbox, chromePid: number, startTime: string): void {
  const stateDir = join(sb.state, 'non-git', 'state', 'browser');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'omc.json'), JSON.stringify({
    chromePid,
    port: 1,
    webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/old',
    startedAt: new Date().toISOString(),
    startTime,
  }));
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

// A port nothing listens on right now; the busy-port tests use it as the start of their range.
function freePort(): Promise<number> {
  return new Promise((resolveFree, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolveFree(port));
    });
  });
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
    const start = await freePort();
    const busy = await occupyPort(start);
    try {
      await expect(findFreePort({ start, count: 3, host: '127.0.0.1' })).resolves.toBe(start + 1);
    } finally {
      await closeServer(busy);
    }
  });

  it('fails when every port in the range is busy', async () => {
    const start = await freePort();
    const count = 3;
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

  it('masks query keys that only contain a secret word', () => {
    expect(redactUrl('http://h:9222/json?access_token=SECRET&apikey=KEY&x=1'))
      .toBe('http://h:9222/json?access_token=***&apikey=***&x=1');
  });

  it('resolves CHROME_PATH before PATH names and reports a missing binary', () => {
    const sb = makeSandbox({ chrome: true });
    expect(resolveExecutable({ env: { CHROME_PATH: join(sb.bin, 'chrome'), PATH: '' }, platform: 'linux' })).toBe(join(sb.bin, 'chrome'));
    expect(resolveExecutable({ env: { CHROME_PATH: join(sb.bin, 'absent'), PATH: sb.bin }, platform: 'linux' })).toBeNull();
    writeExecutable(join(sb.bin, 'chromium'), '');
    expect(resolveExecutable({ env: { PATH: sb.bin }, platform: 'linux' })).toBe(join(sb.bin, 'chromium'));
  });

  it('rejects a profile with an unknown mode', () => {
    expect(() => loadBrowserProfiles(JSON.stringify({ browser: { profiles: { x: { mode: 'remote' } } } }))).toThrow(/mode/);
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
    await sharesOneChrome(makeSandbox({ chrome: true }), {});
  }, 90_000);

  it.runIf(PS !== undefined)('without /proc the start identity comes from ps: two sessions share one Chrome and the last one stops it', async () => {
    const sb = makeSandbox({ chrome: true });
    symlinkSync(PS as string, join(sb.bin, 'ps'));
    const preload = join(sb.root, 'no-proc.cjs');
    writeFileSync(preload, NO_PROC_PRELOAD);
    await sharesOneChrome(sb, { NODE_OPTIONS: `--require "${preload}"` });
  }, 90_000);

  it('a lock without an owner file is recovered once it is older than a few seconds', () => {
    const sb = makeSandbox({ chrome: true });
    const lock = join(sb.state, 'non-git', 'state', 'browser', 'omc.lock');
    mkdirSync(lock, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const result = launcher(sb, ['run'], { FAKE_NPX_ID: 'lk' });
    expect(result.stderr).not.toContain('lock is held');
    expect(result.status).toBe(0);
  }, 60_000);

  it('a lock whose owner pid is dead is recovered', () => {
    const sb = makeSandbox({ chrome: true });
    const lock = join(sb.state, 'non-git', 'state', 'browser', 'omc.lock');
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'owner'), '2147483646');
    expect(launcher(sb, ['run'], { FAKE_NPX_ID: 'lo' }).status).toBe(0);
  }, 60_000);

  it('does not signal a recorded pid that now belongs to another process', () => {
    const sb = makeSandbox({ chrome: true });
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
    const pid = bystander.pid ?? 0;
    try {
      recordManagedState(sb, pid, 'not-the-recorded-start');
      expect(launcher(sb, ['run'], { FAKE_NPX_ID: 'pr' }).status).toBe(0);
      expect(isAlive(pid)).toBe(true);
    } finally {
      bystander.kill();
    }
  }, 60_000);

  it('releasing the last lease does not signal a recorded pid with another start identity', async () => {
    const sb = makeSandbox({ chrome: true });
    const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
    const pid = bystander.pid ?? 0;
    try {
      recordManagedState(sb, pid, 'not-the-recorded-start');
      const kill = vi.spyOn(process, 'kill');
      try {
        await releaseBrowser({ profile: { name: 'omc', mode: 'managed' }, omcRoot: join(sb.state, 'non-git') });
        expect(kill).not.toHaveBeenCalledWith(pid, 'SIGTERM');
      } finally {
        kill.mockRestore();
      }
    } finally {
      bystander.kill();
    }
  }, 60_000);

  it('a release whose identity probe fails keeps the Chrome and its state; the next run reuses that Chrome', async () => {
    const sb = makeSandbox({ chrome: true });
    // The profile directory and the state live under the home directory the sandbox names.
    vi.stubEnv('HOME', sb.home);
    vi.stubEnv('NODE_ENV', 'test');
    const omcRoot = join(sb.state, 'non-git');
    const profile = { name: 'omc', mode: 'managed', headless: true };
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let chromePid = 0;
    try {
      ({ chromePid } = await acquireBrowser({ profile, omcRoot, ownerPid: process.pid, env: sandboxEnv(sb) }));
      expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);

      // The start-identity probe of the recorded pid returns null at release (the test hook of state-lock.mjs).
      vi.stubEnv('OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID', String(chromePid));
      const kill = vi.spyOn(process, 'kill');
      try {
        expect((await releaseBrowser({ profile, omcRoot })).stopped).toBe(false);
        expect(kill).not.toHaveBeenCalledWith(chromePid, 'SIGTERM');
      } finally {
        kill.mockRestore();
      }
      expect(isAlive(chromePid)).toBe(true);
      expect(existsSync(join(omcRoot, 'state', 'browser', 'omc.json'))).toBe(true);
      const message = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(message).toContain(`pid ${chromePid}`);
      expect(message).toContain(browserDataDir('omc', sb.home));

      // The probe works again: the next run recognises the recorded Chrome and does not start a second one.
      vi.stubEnv('OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID', '');
      const again = await acquireBrowser({ profile, omcRoot, ownerPid: process.pid, env: sandboxEnv(sb) });
      expect(again.chromePid).toBe(chromePid);
      expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);

      expect((await releaseBrowser({ profile, omcRoot })).stopped).toBe(true);
      await waitFor(() => !isAlive(chromePid));
      expect(existsSync(join(omcRoot, 'state', 'browser', 'omc.json'))).toBe(false);
    } finally {
      stderr.mockRestore();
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
      expect(result.stderr).toContain(`Chrome pid ${pid} of profile "omc" is alive, but its start identity cannot be read`);
      expect(result.stderr).toContain('not starting a second Chrome');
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
    expect(result.stderr).toContain('cannot read the start time of the Chrome just started; it was stopped');
    expect(readLines(join(sb.root, 'chrome-starts.log'))).toHaveLength(1);
    expect(existsSync(join(sb.state, 'non-git', 'state', 'browser', 'omc.json'))).toBe(false);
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

  it('two runs under one parent keep separate leases: releasing one leaves the other its Chrome', async () => {
    const sb = makeSandbox({ chrome: true });
    const releases = [join(sb.root, 'release-1'), join(sb.root, 'release-2')];
    // Both runs are children of this shell, so they share one parent pid.
    const script = [
      `FAKE_NPX_ID=s1 FAKE_NPX_RELEASE=${releases[0]} "$0" "$@" & p1=$!`,
      `FAKE_NPX_ID=s2 FAKE_NPX_RELEASE=${releases[1]} "$0" "$@" & p2=$!`,
      `wait $p1; echo 1 > ${sb.root}/exit-1`,
      `wait $p2; echo 2 > ${sb.root}/exit-2`,
    ].join('; ');
    const parent = spawn('/bin/sh', ['-c', script, process.execPath, SCRIPT, 'run'], {
      cwd: sb.root,
      env: sandboxEnv(sb),
      stdio: 'ignore',
    });
    const parentDone = new Promise<number | null>((resolveDone) => parent.on('exit', (code) => resolveDone(code)));
    try {
      await waitFor(() => existsSync(join(sb.root, 'npx-s1.json')) && existsSync(join(sb.root, 'npx-s2.json')));
      const chromePid = stateFile(sb).chromePid;
      writeFileSync(releases[0], '');
      await waitFor(() => existsSync(join(sb.root, 'exit-1')));
      expect(existsSync(join(sb.state, 'non-git', 'state', 'browser', 'omc.json'))).toBe(true);
      expect(isAlive(chromePid)).toBe(true);
    } finally {
      for (const path of releases) writeFileSync(path, '');
    }
    expect(await parentDone).toBe(0);
  }, 90_000);

  it('two profiles started at once get different DevTools ports', async () => {
    const sb = makeSandbox({ chrome: true });
    mkdirSync(join(sb.root, '.claude'), { recursive: true });
    writeFileSync(join(sb.root, '.claude', 'omc.jsonc'), JSON.stringify({ browser: { profiles: { work: {} } } }));
    const releases = [join(sb.root, 'release-omc'), join(sb.root, 'release-work')];
    const first = startSession(sb, { FAKE_NPX_ID: 'pp1', FAKE_NPX_RELEASE: releases[0] });
    const second = startSession(sb, { FAKE_NPX_ID: 'pp2', FAKE_NPX_RELEASE: releases[1], OMC_BROWSER_PROFILE: 'work' });
    try {
      await waitFor(() => existsSync(join(sb.root, 'npx-pp1.json')) && existsSync(join(sb.root, 'npx-pp2.json')));
      expect(stateFile(sb, 'omc').port).not.toBe(stateFile(sb, 'work').port);
    } finally {
      for (const path of releases) writeFileSync(path, '');
      await Promise.all([first.done, second.done]);
    }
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

  it('doctor masks the token of an attach endpoint in its output', () => {
    const sb = makeSandbox({ chrome: true });
    mkdirSync(join(sb.root, '.claude'), { recursive: true });
    writeFileSync(join(sb.root, '.claude', 'omc.jsonc'), JSON.stringify({
      browser: { profiles: { remote: { mode: 'attach', cdpUrl: 'http://127.0.0.1:1/?token=SECRET' } } },
    }));
    const result = launcher(sb, ['doctor', '--profile', 'remote']);
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('token=***');
    expect(`${result.stdout}${result.stderr}`).not.toContain('SECRET');
  });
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

describe('launcher without the ws package stops at load, before any browser can start', () => {
  let plain: string;

  beforeAll(() => {
    // A copy of scripts/ outside the repo: no node_modules directory is on its resolution path.
    plain = mkdtempSync(join(tmpdir(), 'omc-browser-plain-'));
    cpSync(join(REPO, 'scripts'), join(plain, 'scripts'), { recursive: true });
    // A stub jsonc-parser, so the first package the launcher fails to load is ws, imported by the dialog guard.
    const stub = join(plain, 'node_modules', 'jsonc-parser');
    mkdirSync(stub, { recursive: true });
    writeFileSync(join(stub, 'package.json'), JSON.stringify({ name: 'jsonc-parser', type: 'module', main: 'index.js' }));
    writeFileSync(join(stub, 'index.js'), 'export function parse() { return {}; }\n');
  });

  afterAll(() => {
    rmSync(plain, { recursive: true, force: true });
  });

  it('run fails on the missing ws package, so no browser starts without the dialog guard', () => {
    const result = spawnSync(process.execPath, [join(plain, 'scripts', 'browser-mcp.mjs'), 'run'], {
      cwd: plain,
      encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('ERR_MODULE_NOT_FOUND');
    expect(result.stderr).toContain("Cannot find package 'ws'");
  });

});

describe('omc.jsonc parsing', () => {
  it('reads omc.jsonc with comments, trailing commas and comment-like text inside strings', () => {
    const profiles = loadBrowserProfiles(`// header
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

  it('keeps // inside a string that holds an escaped quote', () => {
    const text = JSON.stringify({ browser: { profiles: { work: { allowedOrigins: ['https://a.com/"//x'] } } } });
    expect(loadBrowserProfiles(text).get('work')?.allowedOrigins).toEqual(['https://a.com/"//x']);
  });

  it('strips a leading byte order mark', () => {
    const text = `\uFEFF${JSON.stringify({ browser: { profiles: { work: { headless: false } } } })}`;
    expect(loadBrowserProfiles(text).get('work')?.headless).toBe(false);
  });

  it('reads CRLF line endings', () => {
    const text = '// header\r\n{\r\n  "browser": {\r\n    "profiles": {\r\n      "work": { "headless": false } // note\r\n    }\r\n  }\r\n}\r\n';
    expect(loadBrowserProfiles(text).get('work')?.headless).toBe(false);
  });

  it('rejects an unterminated block comment and broken JSON with the JSONC message', () => {
    expect(() => loadBrowserProfiles('{ /* never closed')).toThrow('omc.jsonc is not valid JSONC');
    expect(() => loadBrowserProfiles('{"browser": ')).toThrow('omc.jsonc is not valid JSONC');
  });
});
