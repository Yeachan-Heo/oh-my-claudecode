/**
 * Tests for `omc headroom` and `omc doctor headroom` (src/cli/commands/headroom.ts).
 * The `headroom` program is a fake (src/__tests__/fixtures/fake-headroom.mjs) placed first on PATH;
 * no network leaves the loopback interface.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  doctorHeadroomCommand,
  headroomSetupMcpCommand,
  headroomStartCommand,
  headroomStatePath,
  headroomStatusCommand,
  headroomStopCommand,
  isProcessAlive,
  readHeadroomState,
  splitWindowsCommandLine,
} from '../headroom.js';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '__tests__', 'fixtures', 'fake-headroom.mjs');
// The real shim body that the provider launcher writes, so the doctor test sees what a provider session leaves on PATH.
const { shimBody } = createRequire(import.meta.url)('../../../../scripts/provider/lib/settings.cjs') as {
  shimBody: (name: string, target: string) => string;
};
const SAVED_ENV_KEYS = [
  'OMC_HOME', 'PATH', 'FAKE_HEADROOM_LOG', 'FAKE_CLAUDE_OUT', 'OMC_HEADROOM_MODE', 'OMC_HEADROOM_BEACON',
] as const;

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

function readFakeHeadroomCalls(file: string): Array<{ args: string[]; beacon: string | null }> {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function waitUntilDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  return false;
}

/** A live process whose command line names neither `proxy` nor headroom. */
function spawnForeignProcess(): { pid: number; kill: () => void } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (child.pid === undefined) throw new Error('foreign process did not start');
  return { pid: child.pid, kill: () => { child.kill(); } };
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

const COMMAND_LINE_TIMEOUT_MS = 5_000;
const COMMAND_LINE_POLL_MS = 10;

/**
 * Waits until the process shows its own command line. Node's spawn returns when the child's CLOEXEC
 * descriptors close inside execve, before Linux installs the new argument area (begin_new_exec runs
 * before the ELF loader calls setup_arg_pages), so /proc/<pid>/cmdline can read empty for a moment
 * under load. A process that never shows it fails clearly instead of racing the checks that read it.
 */
async function waitForOwnCommandLine(pid: number, argv: string[]): Promise<void> {
  if (process.platform !== 'linux') return;
  const deadline = Date.now() + COMMAND_LINE_TIMEOUT_MS;
  for (;;) {
    let args: string[] = [];
    try {
      args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter((token) => token !== '');
    } catch {
      // Process gone or procfs entry in transition.
    }
    if (argv.length > 0 && args.length >= argv.length
      && argv.every((token, index) => args[args.length - argv.length + index] === token)) return;
    if (!isProcessAlive(pid)) {
      throw new Error(`command-line process ${pid} exited before it showed its command line (${argv.join(' ')})`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`command-line process ${pid} did not show its command line (${argv.join(' ')}) within ${COMMAND_LINE_TIMEOUT_MS} ms`);
    }
    await new Promise((resolve) => { setTimeout(resolve, COMMAND_LINE_POLL_MS); });
  }
}

/**
 * A live node process whose command line is `node -e <script> -- <argv...>`. With `listenPort` it
 * answers GET /health on that loopback port; without it the process only stays alive.
 */
async function spawnCommandLine(argv: string[], listenPort?: number): Promise<{ pid: number; kill: () => void }> {
  const serve = listenPort === undefined
    ? ''
    : `require('http').createServer((req, res) => res.end()).listen(${listenPort}, '127.0.0.1');`;
  const child = spawn(process.execPath, ['-e', `${serve}setInterval(() => {}, 1000);`, '--', ...argv], { stdio: 'ignore' });
  const kill = () => { child.kill(); };
  const pid = child.pid;
  if (pid === undefined) throw new Error('command-line process did not start');
  try {
    await waitForOwnCommandLine(pid, argv);
    if (listenPort !== undefined) await waitForHealth(listenPort);
  } catch (error) {
    kill();
    throw error;
  }
  return { pid, kill };
}

describe('omc headroom', () => {
  let root: string;
  let bin: string;
  let savedEnv: Record<string, string | undefined>;
  let logged: string[];
  let errors: string[];

  beforeEach(() => {
    savedEnv = Object.fromEntries(SAVED_ENV_KEYS.map((key) => [key, process.env[key]]));
    root = mkdtempSync(join(tmpdir(), 'omc-headroom-'));
    bin = join(root, 'bin');
    mkdirSync(bin);
    copyFileSync(FIXTURE, join(bin, 'headroom'));
    chmodSync(join(bin, 'headroom'), 0o755);
    process.env.OMC_HOME = join(root, 'omc-home');
    process.env.PATH = `${bin}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.FAKE_HEADROOM_LOG = join(root, 'headroom.log');
    delete process.env.OMC_HEADROOM_MODE;
    delete process.env.OMC_HEADROOM_BEACON;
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
    for (const key of SAVED_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('start runs the proxy detached on 127.0.0.1 in cache mode and writes the pidfile with the port', async () => {
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) })).toBe(0);

    const state = readHeadroomState();
    expect(state).toEqual({ pid: expect.any(Number), port });
    expect(existsSync(headroomStatePath())).toBe(true);
    const calls = readFakeHeadroomCalls(process.env.FAKE_HEADROOM_LOG as string);
    expect(calls.at(-1)?.args).toEqual(['proxy', '--host', '127.0.0.1', '--port', String(port), '--mode', 'cache']);

    expect(await headroomStatusCommand()).toBe(0);
    expect(logged).toContain(`running 127.0.0.1:${port}`);
  });

  it('start sets HEADROOM_BEACON=off in the child unless OMC_HEADROOM_BEACON=on', async () => {
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) })).toBe(0);
    expect(readFakeHeadroomCalls(process.env.FAKE_HEADROOM_LOG as string).at(-1)?.beacon).toBe('off');
    const firstPid = (readHeadroomState() as { pid: number }).pid;
    headroomStopCommand();
    expect(await waitUntilDead(firstPid)).toBe(true);

    const beaconPort = await freePort();
    const env = { ...process.env, OMC_HEADROOM_BEACON: 'on' };
    expect(await headroomStartCommand({ port: String(beaconPort) }, env)).toBe(0);
    expect(readFakeHeadroomCalls(process.env.FAKE_HEADROOM_LOG as string).at(-1)?.beacon).not.toBe('off');
  });

  it('start passes OMC_HEADROOM_MODE=token as --mode token', async () => {
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) }, { ...process.env, OMC_HEADROOM_MODE: 'token' })).toBe(0);
    expect(readFakeHeadroomCalls(process.env.FAKE_HEADROOM_LOG as string).at(-1)?.args).toContain('token');
  });

  it('start refuses an unknown OMC_HEADROOM_MODE before any process is spawned', async () => {
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) }, { ...process.env, OMC_HEADROOM_MODE: 'turbo' })).toBe(1);
    expect(readHeadroomState()).toBeNull();
    expect(readFakeHeadroomCalls(process.env.FAKE_HEADROOM_LOG as string)).toEqual([]);
  });

  it('start refuses a port that already accepts connections, spawns nothing and writes no pidfile', async () => {
    const port = await freePort();
    const occupant = await spawnCommandLine(['other-server', '--port', String(port)], port);
    try {
      expect(await headroomStartCommand({ port: String(port) })).toBe(1);
      expect(errors.join('\n')).toContain(`127.0.0.1:${port} is already in use`);
      expect(existsSync(headroomStatePath())).toBe(false);
      expect(readFakeHeadroomCalls(process.env.FAKE_HEADROOM_LOG as string)).toEqual([]);
    } finally {
      occupant.kill();
    }
  });

  it('splits a Windows command line and keeps a quoted path whole', () => {
    expect(splitWindowsCommandLine('"C:\\Program Files\\headroom\\headroom.exe" proxy --host 127.0.0.1 --port 8787')).toEqual([
      'C:\\Program Files\\headroom\\headroom.exe', 'proxy', '--host', '127.0.0.1', '--port', '8787',
    ]);
    expect(splitWindowsCommandLine('node.exe -e "a b" -- x  ')).toEqual(['node.exe', '-e', 'a b', '--', 'x']);
    expect(splitWindowsCommandLine('')).toEqual([]);
  });

  it('start without headroom on PATH exits 1 with the install hint and writes no pidfile', async () => {
    const empty = join(root, 'empty');
    mkdirSync(empty);
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) }, { ...process.env, PATH: empty })).toBe(1);
    expect(errors.join('\n')).toContain('pip install headroom-ai');
    expect(existsSync(headroomStatePath())).toBe(false);
  });

  it('stop ends the proxy process and removes the pidfile', async () => {
    const port = await freePort();
    expect(await headroomStartCommand({ port: String(port) })).toBe(0);
    const { pid } = readHeadroomState() as { pid: number };

    expect(headroomStopCommand()).toBe(0);
    expect(existsSync(headroomStatePath())).toBe(false);
    expect(await waitUntilDead(pid)).toBe(true);
  });

  it('status prints stopped and exits 1 when no pidfile exists', async () => {
    expect(await headroomStatusCommand()).toBe(1);
    expect(logged).toContain('stopped');
  });

  it('start does not adopt a stale pidfile whose pid is a live foreign process', async () => {
    const foreign = spawnForeignProcess();
    try {
      writeHeadroomPidfile(foreign.pid, await freePort());
      const port = await freePort();
      expect(await headroomStartCommand({ port: String(port) })).toBe(0);
      const state = readHeadroomState();
      expect(state).toEqual({ pid: expect.any(Number), port });
      expect(state?.pid).not.toBe(foreign.pid);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      expect(isProcessAlive(foreign.pid)).toBe(true);
    } finally {
      foreign.kill();
    }
  });

  it('stop never signals a live foreign process named by a stale pidfile', async () => {
    const foreign = spawnForeignProcess();
    try {
      writeHeadroomPidfile(foreign.pid, await freePort());
      expect(headroomStopCommand()).toBe(0);
      expect(existsSync(headroomStatePath())).toBe(false);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      expect(isProcessAlive(foreign.pid)).toBe(true);
    } finally {
      foreign.kill();
    }
  });

  it('status reports a stale pidfile whose pid is a live foreign process as stopped', async () => {
    const foreign = spawnForeignProcess();
    try {
      writeHeadroomPidfile(foreign.pid, await freePort());
      expect(await headroomStatusCommand()).toBe(1);
      expect(logged).toContain('stopped');
      expect(logged.join('\n')).not.toContain('running');
    } finally {
      foreign.kill();
    }
  });

  it('status and stop ignore a healthy proxy whose pidfile records another port', async () => {
    const port = await freePort();
    const proxy = await spawnCommandLine(['fake-headroom', 'proxy', '--port', String(port)], port);
    try {
      const recorded = await freePort();
      writeHeadroomPidfile(proxy.pid, recorded);
      expect(await headroomStatusCommand()).toBe(1);
      expect(logged).toContain('stopped');

      writeHeadroomPidfile(proxy.pid, recorded);
      expect(headroomStopCommand()).toBe(0);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      expect(isProcessAlive(proxy.pid)).toBe(true);
    } finally {
      proxy.kill();
    }
  });

  it.each([
    ['does not name headroom', ['proxy-stub', 'proxy']],
    ['does not name the proxy subcommand', ['fake-headroom', 'serve']],
  ])('a healthy process on the recorded port whose command line %s is not the proxy', async (_label, argv) => {
    const port = await freePort();
    const other = await spawnCommandLine([...argv, '--port', String(port)], port);
    try {
      writeHeadroomPidfile(other.pid, port);
      expect(await headroomStatusCommand()).toBe(1);
      expect(logged).toContain('stopped');

      writeHeadroomPidfile(other.pid, port);
      expect(headroomStopCommand()).toBe(0);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      expect(isProcessAlive(other.pid)).toBe(true);
    } finally {
      other.kill();
    }
  });

  it('status reports a headroom proxy process that does not answer GET /health as stopped, and stop still ends it', async () => {
    const port = await freePort();
    const hung = await spawnCommandLine(['fake-headroom', 'proxy', '--port', String(port)]);
    try {
      writeHeadroomPidfile(hung.pid, port);
      expect(await headroomStatusCommand()).toBe(1);
      expect(logged).toContain('stopped');
      expect(readHeadroomState()).toEqual({ pid: hung.pid, port });

      expect(headroomStopCommand()).toBe(0);
      expect(await waitUntilDead(hung.pid)).toBe(true);
    } finally {
      hung.kill();
    }
  });

  it('setup-mcp prints the claude command without running it, and runs it with --write', () => {
    const out = join(root, 'claude.out');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho "ARGS=$*" >> "${out}"\n`);
    chmodSync(join(bin, 'claude'), 0o755);

    expect(headroomSetupMcpCommand({})).toBe(0);
    expect(logged.join('\n')).toContain('claude mcp add --scope project headroom -- headroom mcp serve');
    expect(existsSync(out)).toBe(false);

    expect(headroomSetupMcpCommand({ write: true })).toBe(0);
    expect(readFileSync(out, 'utf8')).toContain('ARGS=mcp add --scope project headroom -- headroom mcp serve');
  });
});

describe('omc doctor headroom', () => {
  let savedPath: string;
  let logged: string[];

  beforeEach(() => {
    savedPath = process.env.PATH ?? '';
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { logged.push(parts.join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['cache', 'token'])('prints the mode %s without a warning and exits 0', (mode) => {
    expect(doctorHeadroomCommand({ PATH: savedPath, OMC_HEADROOM_MODE: mode })).toBe(0);
    expect(logged.join('\n')).toBe(`ok headroom mode: ${mode}`);
  });

  it('warns when a provider shell (the claude shim of a provider session) is first on PATH', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-provider-shim-'));
    try {
      writeFileSync(join(dir, 'claude'), shimBody('claude', '/opt/omc/scripts/provider/provider-worker.cjs'));
      expect(doctorHeadroomCommand({ PATH: dir })).toBe(0);
      expect(logged.join('\n')).toMatch(/warn.*provider shell/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints no provider warning for a claude that is not a provider shim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-provider-shim-'));
    try {
      writeFileSync(join(dir, 'claude'), '#!/bin/sh\n# mentions provider-launch.cjs only in a comment\nexec /usr/bin/claude "$@"\n');
      expect(doctorHeadroomCommand({ PATH: dir })).toBe(0);
      expect(logged.join('\n')).not.toMatch(/provider shell/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hardens the Windows exe search in the probe before it spawns headroom or claude', () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'scripts', 'probe-headroom.mjs'), 'utf8');
    const harden = source.indexOf('hardenWindowsExeSearch();');
    expect(source).toContain("import { hardenWindowsExeSearch } from './lib/windows-search.mjs';");
    expect(harden).toBeGreaterThan(-1);
    expect(harden).toBeLessThan(source.indexOf("spawn('headroom'"));
    expect(harden).toBeLessThan(source.indexOf("spawnSync('claude'"));
  });
});
