/**
 * Windows-only tests for the proxy's process check in src/cli/commands/headroom.ts. The process is
 * verified by the CommandLine that Win32_Process reports, so these tests start real node processes
 * with the proxy's arguments. A `headroom` program on PATH is a copy of node.exe, so `start` runs
 * its real spawn and health path.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  headroomStartCommand,
  headroomStatePath,
  headroomStatusCommand,
  headroomStopCommand,
  isProcessAlive,
  readHeadroomState,
  resolveHeadroomLaunch,
} from '../headroom.js';

/** PowerShell starts take seconds on a CI runner; each check runs it once. */
const TIMEOUT_MS = 60_000;

/** Stands in for `headroom proxy`: node runs this file when the copied node.exe gets `proxy` as its script. */
const PROXY_SCRIPT = [
  "const port = Number(process.argv[process.argv.indexOf('--port') + 1]);",
  "require('http').createServer((req, res) => res.end()).listen(port, '127.0.0.1');",
  'setInterval(() => {}, 1000);',
].join('\n');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function writeHeadroomPidfile(pid: number, port: number): void {
  mkdirSync(dirname(headroomStatePath()), { recursive: true });
  writeFileSync(headroomStatePath(), JSON.stringify({ pid, port }));
}

/** Resolves once GET /health on 127.0.0.1:<port> answers 200; rejects after about 5 s. */
async function waitForHealth(port: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      await response.body?.cancel();
      if (response.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  throw new Error(`no GET /health 200 on 127.0.0.1:${port}`);
}

/**
 * A live node process whose command line is `node -e <script> -- <argv...>`. With `listenPort` it
 * answers GET /health on that loopback port.
 */
async function spawnCommandLine(argv: string[], listenPort?: number): Promise<{ pid: number; kill: () => void }> {
  const serve = listenPort === undefined
    ? ''
    : `require('http').createServer((req, res) => res.end()).listen(${listenPort}, '127.0.0.1');`;
  const child = spawn(process.execPath, ['-e', `${serve}setInterval(() => {}, 1000);`, '--', ...argv], { stdio: 'ignore' });
  const kill = () => { child.kill(); };
  const pid = child.pid;
  if (pid === undefined) throw new Error('command-line process did not start');
  if (listenPort !== undefined) {
    try {
      await waitForHealth(listenPort);
    } catch (error) {
      kill();
      throw error;
    }
  }
  return { pid, kill };
}

/** A live node process whose command line names neither `proxy` nor headroom. */
function spawnForeignProcess(): { pid: number; kill: () => void } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (child.pid === undefined) throw new Error('foreign process did not start');
  return { pid: child.pid, kill: () => { child.kill(); } };
}

async function waitUntilDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  return false;
}

/** True once nothing accepts TCP connections on 127.0.0.1:<port>. */
async function waitUntilPortFree(port: number): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.1', port });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => { resolve(false); });
    });
    if (!open) return true;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  return false;
}

/** Directory holding a copy of node.exe named `name`; first on PATH, that copy runs as the program `name`. */
function copyNodeAs(root: string, dir: string, name: string): string {
  const bin = join(root, dir);
  mkdirSync(bin, { recursive: true });
  copyFileSync(process.execPath, join(bin, name));
  return bin;
}

/** Puts `dir` first on PATH. The returned function restores the previous PATH. */
function prependPath(dir: string): () => void {
  const saved = process.env.PATH;
  process.env.PATH = saved === undefined ? dir : `${dir}${delimiter}${saved}`;
  return () => {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  };
}

describe.runIf(process.platform === 'win32')('omc headroom on Windows', () => {
  let root: string;
  let savedOmcHome: string | undefined;
  let logged: string[];
  let errors: string[];

  beforeEach(() => {
    savedOmcHome = process.env.OMC_HOME;
    root = mkdtempSync(join(tmpdir(), 'omc-headroom-win-'));
    process.env.OMC_HOME = join(root, 'omc-home');
    logged = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { logged.push(parts.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { errors.push(parts.join(' ')); });
  });

  afterEach(async () => {
    const state = readHeadroomState();
    if (state) {
      headroomStopCommand();
      await waitUntilDead(state.pid);
    }
    vi.restoreAllMocks();
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('status reports a recorded proxy verified by its Windows command line', async () => {
    const port = await freePort();
    const proxy = await spawnCommandLine(['fake-headroom', 'proxy', '--port', String(port)], port);
    try {
      writeHeadroomPidfile(proxy.pid, port);
      expect(await headroomStatusCommand()).toBe(0);
      expect(logged).toEqual([`running 127.0.0.1:${port}`]);
    } finally {
      proxy.kill();
    }
  }, TIMEOUT_MS);

  it('start reuses the verified proxy on its port instead of refusing on Windows', async () => {
    const port = await freePort();
    const proxy = await spawnCommandLine(['fake-headroom', 'proxy', '--port', String(port)], port);
    try {
      writeHeadroomPidfile(proxy.pid, port);
      expect(await headroomStartCommand({ port: String(port) })).toBe(0);
      expect(logged).toEqual([`running 127.0.0.1:${port}`]);
      expect(errors).toEqual([]);
    } finally {
      proxy.kill();
    }
  }, TIMEOUT_MS);

  it('status removes a pidfile whose process is not the proxy', async () => {
    const port = await freePort();
    const foreign = spawnForeignProcess();
    try {
      writeHeadroomPidfile(foreign.pid, port);
      expect(await headroomStatusCommand()).toBe(1);
      expect(logged).toEqual(['stopped']);
      expect(readHeadroomState()).toBeNull();
    } finally {
      foreign.kill();
    }
  }, TIMEOUT_MS);

  it('stop ends the verified proxy and removes the pidfile', async () => {
    const port = await freePort();
    const proxy = await spawnCommandLine(['fake-headroom', 'proxy', '--port', String(port)], port);
    try {
      writeHeadroomPidfile(proxy.pid, port);
      expect(headroomStopCommand()).toBe(0);
      expect(await waitUntilDead(proxy.pid)).toBe(true);
      expect(readHeadroomState()).toBeNull();
    } finally {
      proxy.kill();
    }
  }, TIMEOUT_MS);

  it('start launches the proxy through headroom on PATH; status and stop then end it', async () => {
    const port = await freePort();
    const scripts = join(root, 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'proxy.js'), PROXY_SCRIPT);
    const savedCwd = process.cwd();
    process.chdir(scripts);
    const restorePath = prependPath(copyNodeAs(root, 'bin', 'headroom.exe'));
    try {
      expect(await headroomStartCommand({ port: String(port) })).toBe(0);
      const state = readHeadroomState();
      if (state === null) throw new Error('start wrote no pidfile');
      expect(state.port).toBe(port);
      expect(isProcessAlive(state.pid)).toBe(true);
      expect(await headroomStatusCommand()).toBe(0);
      expect(headroomStopCommand()).toBe(0);
      expect(await waitUntilDead(state.pid)).toBe(true);
      expect(readHeadroomState()).toBeNull();
      expect(logged).toEqual([`running 127.0.0.1:${port}`, `running 127.0.0.1:${port}`, 'stopped']);
      expect(errors).toEqual([]);
    } finally {
      restorePath();
      process.chdir(savedCwd);
    }
  }, TIMEOUT_MS);

  it('start stops its own child when its command line cannot be read, and leaves no pidfile', async () => {
    const port = await freePort();
    const scripts = join(root, 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'proxy.js'), PROXY_SCRIPT);
    const savedCwd = process.cwd();
    process.chdir(scripts);
    // The broken powershell.exe shadows the real one. The child answers GET /health, but its pid cannot be verified.
    const restoreBrokenPowershell = prependPath(copyNodeAs(root, 'no-powershell', 'powershell.exe'));
    const restoreHeadroom = prependPath(copyNodeAs(root, 'bin', 'headroom.exe'));
    try {
      expect(await headroomStartCommand({ port: String(port) })).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('cannot verify the process started');
      expect(readHeadroomState()).toBeNull();
      expect(await waitUntilPortFree(port)).toBe(true);
    } finally {
      restoreHeadroom();
      restoreBrokenPowershell();
      process.chdir(savedCwd);
    }
  }, TIMEOUT_MS);

  it('start refuses a port that already accepts connections and writes no pidfile', async () => {
    const blocker = createServer(() => {});
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => { resolve(); });
    });
    const { port } = blocker.address() as AddressInfo;
    try {
      expect(await headroomStartCommand({ port: String(port) })).toBe(1);
      expect(errors).toEqual([`[omc] headroom: 127.0.0.1:${port} is already in use; choose another port with --port.`]);
      expect(readHeadroomState()).toBeNull();
    } finally {
      await new Promise<void>((resolve) => { blocker.close(() => { resolve(); }); });
    }
  }, TIMEOUT_MS);

  it('keeps the pidfile and the process when the command line cannot be read', async () => {
    const port = await freePort();
    const proxy = await spawnCommandLine(['fake-headroom', 'proxy', '--port', String(port)], port);
    // A powershell.exe that cannot answer: node rejects its -NoProfile option and exits 9, so the CIM query fails.
    const restorePath = prependPath(copyNodeAs(root, 'no-powershell', 'powershell.exe'));
    try {
      writeHeadroomPidfile(proxy.pid, port);
      expect(await headroomStatusCommand()).toBe(1);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain(`pid ${proxy.pid} is unverified`);
      expect(logged[0]).toContain(headroomStatePath());
      expect(readHeadroomState()).toEqual({ pid: proxy.pid, port });

      expect(await headroomStartCommand({ port: String(port) })).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`pid ${proxy.pid} is unverified`);
      expect(readHeadroomState()).toEqual({ pid: proxy.pid, port });

      expect(headroomStopCommand()).toBe(1);
      expect(errors).toHaveLength(2);
      expect(readHeadroomState()).toEqual({ pid: proxy.pid, port });
      expect(isProcessAlive(proxy.pid)).toBe(true);

      const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
      try {
        const launch = await resolveHeadroomLaunch({ OMC_HEADROOM: '1', ANTHROPIC_API_KEY: 'test-key' }, root);
        expect(launch.ok).toBe(false);
        if (launch.ok) throw new Error('launch allowed with an unverified pid');
        expect(launch.message).toContain('cannot verify');
      } finally {
        if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
      }
    } finally {
      restorePath();
      proxy.kill();
    }
  }, TIMEOUT_MS);
});
