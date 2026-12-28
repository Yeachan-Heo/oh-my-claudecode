/**
 * Tests for the `--headroom` launch flag (src/cli/launch.ts, src/cli/commands/headroom.ts).
 * A real fake proxy (src/__tests__/fixtures/fake-headroom.mjs) answers GET /health on loopback
 * for the cases where the proxy must be running. The stale-pidfile cases name a live process
 * that is not the proxy.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTmuxClaudeCommand, extractHeadroomFlag, launchCommand } from '../launch.js';
import { headroomStatePath, resolveHeadroomLaunch } from '../commands/headroom.js';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '__tests__', 'fixtures', 'fake-headroom.mjs');
const SAVED_ENV_KEYS = ['OMC_HOME', 'OMC_HEADROOM', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'OMC_PROXY_TRANSPARENT', 'OMC_ALLOW_LOOPBACK_PROXY_PORT', 'CLAUDE_CONFIG_DIR'] as const;

// launchCommand reaches `claude` through execFileSync in runClaudeDirect (the launch policy is
// forced to direct below). The mock records the argv and env of each call and does not run claude.
const claudeCalls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    execFileSync: vi.fn((file: string, args?: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
      if (file !== 'claude') {
        // Other programs run for real: the proxy check reads a process command line through ps where /proc is absent.
        return (actual.execFileSync as (...params: unknown[]) => Buffer)(file, args, options);
      }
      claudeCalls.push({ args: [...(args ?? [])], env: { ...(options?.env ?? process.env) } });
      return Buffer.alloc(0);
    }),
  };
});

vi.mock('../tmux-utils.js', async () => {
  const actual = await vi.importActual<typeof import('../tmux-utils.js')>('../tmux-utils.js');
  return {
    ...actual,
    isClaudeAvailable: () => true,
    resolveLaunchPolicy: () => 'direct' as const,
  };
});

function deadPid(): number {
  // The pid of a child that has already exited: nothing else should hold it.
  return spawnSync(process.execPath, ['-e', '']).pid as number;
}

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

/** Starts the fake proxy on loopback and resolves once it answers GET /health with 200. */
async function startFakeProxy(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [FIXTURE, 'proxy', '--host', '127.0.0.1', '--port', String(port), '--mode', 'cache'], {
    stdio: 'ignore',
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      await response.body?.cancel();
      if (response.status === 200) return child;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  child.kill('SIGTERM');
  throw new Error('fake headroom proxy did not answer /health');
}

/** A live process whose command line names neither `proxy` nor headroom. */
function spawnForeignProcess(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (child.pid === undefined) throw new Error('foreign process did not start');
  return child;
}

/** A live process on the command line of a headroom proxy that never listens, so GET /health fails. */
function spawnHungProxy(port: number): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', 'fake-headroom', 'proxy', '--port', String(port)], { stdio: 'ignore' });
  if (child.pid === undefined) throw new Error('hung proxy did not start');
  return child;
}

function writeState(pid: number, port: number): void {
  mkdirSync(dirname(headroomStatePath()), { recursive: true });
  writeFileSync(headroomStatePath(), JSON.stringify({ pid, port }));
}

/** Loads the modules again: the switches of a settings.json written by the test are read when settings-env.ts loads. */
async function importLaunchFromSettings() {
  vi.resetModules();
  const launch = await import('../launch.js');
  const settings = await import('../settings-env.js');
  return { launch, settings };
}

describe('extractHeadroomFlag', () => {
  it('reports the flag as enabled and strips it, keeping every other argument', () => {
    expect(extractHeadroomFlag(['--headroom', '-p', 'x'])).toEqual({ headroomEnabled: true, remainingArgs: ['-p', 'x'] });
  });

  it('leaves the arguments alone and reports disabled without the flag', () => {
    expect(extractHeadroomFlag(['--madmax', '-p', 'x'])).toEqual({ headroomEnabled: false, remainingArgs: ['--madmax', '-p', 'x'] });
  });
});

describe('resolveHeadroomLaunch', () => {
  let root: string;
  let savedEnv: Record<string, string | undefined>;
  let proxies: ChildProcess[];
  let foreign: ChildProcess[];

  beforeEach(() => {
    savedEnv = Object.fromEntries(SAVED_ENV_KEYS.map((key) => [key, process.env[key]]));
    root = mkdtempSync(join(tmpdir(), 'omc-headroom-launch-'));
    process.env.OMC_HOME = join(root, 'omc-home');
    for (const key of SAVED_ENV_KEYS) {
      if (key !== 'OMC_HOME') delete process.env[key];
    }
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    proxies = [];
    foreign = [];
  });

  afterEach(() => {
    for (const child of [...proxies, ...foreign]) child.kill('SIGTERM');
    for (const key of SAVED_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  const apiKeyEnv = { OMC_HEADROOM: '1', ANTHROPIC_API_KEY: 'test-key' };

  /** Starts a running fake proxy and points the pidfile at it, so only the gate under test can refuse. */
  async function runningProxy(): Promise<void> {
    const port = await freePort();
    const proxy = await startFakeProxy(port);
    proxies.push(proxy);
    writeState(proxy.pid as number, port);
  }

  it('refuses without the OMC_HEADROOM=1 switch, even when every other input is valid and the proxy runs', async () => {
    await runningProxy();
    const result = await resolveHeadroomLaunch({ ANTHROPIC_API_KEY: 'test-key' });
    expect(result).toEqual({ ok: false, message: expect.stringContaining('OMC_HEADROOM=1') });
  });

  it('refuses when ANTHROPIC_BASE_URL is already set, even when the proxy runs', async () => {
    await runningProxy();
    const result = await resolveHeadroomLaunch({ ...apiKeyEnv, ANTHROPIC_BASE_URL: 'https://x.example' });
    expect(result).toEqual({ ok: false, message: expect.stringContaining('ANTHROPIC_BASE_URL') });
  });

  it('refuses a subscription login: no ANTHROPIC_API_KEY in the environment, even when the proxy runs', async () => {
    await runningProxy();
    const result = await resolveHeadroomLaunch({ OMC_HEADROOM: '1' });
    expect(result).toEqual({ ok: false, message: expect.stringContaining('ANTHROPIC_API_KEY') });
  });

  it('refuses when the proxy is not running (no pidfile, or a dead pid)', async () => {
    expect((await resolveHeadroomLaunch({ ...apiKeyEnv })).ok).toBe(false);
    writeState(deadPid(), 18787);
    expect((await resolveHeadroomLaunch({ ...apiKeyEnv })).ok).toBe(false);
  });

  it('refuses a stale pidfile whose pid is a live process that is not the proxy, even when a healthy server answers on its port', async () => {
    const child = spawnForeignProcess();
    foreign.push(child);
    const port = await freePort();
    const server = createHttpServer((_request, response) => {
      response.statusCode = 200;
      response.end('ok');
    });
    await new Promise<void>((resolve) => { server.listen(port, '127.0.0.1', resolve); });
    try {
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      await health.body?.cancel();
      expect(health.status).toBe(200);
      writeState(child.pid as number, port);
      expect(await resolveHeadroomLaunch({ ...apiKeyEnv })).toEqual({ ok: false, message: expect.stringContaining('not running') });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    }
  });

  it('refuses when Bedrock or Vertex is selected in the process environment, even when the proxy runs', async () => {
    await runningProxy();
    expect(await resolveHeadroomLaunch({ ...apiKeyEnv, CLAUDE_CODE_USE_BEDROCK: '1' })).toEqual({ ok: false, message: expect.stringContaining('Bedrock') });
    expect(await resolveHeadroomLaunch({ ...apiKeyEnv, CLAUDE_CODE_USE_VERTEX: 'true' })).toEqual({ ok: false, message: expect.stringContaining('Vertex') });
  });

  it('refuses when the user or project settings env sets ANTHROPIC_BASE_URL or selects Bedrock, and when a settings file cannot be read', async () => {
    await runningProxy();
    const projectDir = join(root, 'project');
    const userSettings = join(root, 'claude', 'settings.json');
    const projectSettings = join(projectDir, '.claude', 'settings.local.json');
    mkdirSync(dirname(userSettings), { recursive: true });
    mkdirSync(dirname(projectSettings), { recursive: true });
    writeFileSync(userSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://x.example' } }));
    expect(await resolveHeadroomLaunch({ ...apiKeyEnv }, projectDir)).toEqual({ ok: false, message: expect.stringContaining('ANTHROPIC_BASE_URL') });
    rmSync(userSettings);
    writeFileSync(projectSettings, JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: '1' } }));
    expect(await resolveHeadroomLaunch({ ...apiKeyEnv }, projectDir)).toEqual({ ok: false, message: expect.stringContaining('Bedrock') });
    writeFileSync(projectSettings, '{ not json');
    expect(await resolveHeadroomLaunch({ ...apiKeyEnv }, projectDir)).toEqual({ ok: false, message: expect.stringContaining('cannot read') });
  });

  it('refuses a pidfile whose pid is a running headroom proxy on another port', async () => {
    const proxy = await startFakeProxy(await freePort());
    proxies.push(proxy);
    writeState(proxy.pid as number, await freePort());
    expect(await resolveHeadroomLaunch({ ...apiKeyEnv })).toEqual({ ok: false, message: expect.stringContaining('not running') });
  });

  it('refuses a pidfile whose pid is a headroom proxy process that does not answer GET /health', async () => {
    const port = await freePort();
    const hung = spawnHungProxy(port);
    foreign.push(hung);
    writeState(hung.pid as number, port);
    expect(await resolveHeadroomLaunch({ ...apiKeyEnv })).toEqual({ ok: false, message: expect.stringContaining('not running') });
  });

  it('returns the loopback address, the port allowance and the transparent marker, with the Remote Control notice', async () => {
    const port = await freePort();
    const proxy = await startFakeProxy(port);
    proxies.push(proxy);
    writeState(proxy.pid as number, port);

    const result = await resolveHeadroomLaunch({ ...apiKeyEnv });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.env).toEqual({
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      OMC_ALLOW_LOOPBACK_PROXY_PORT: String(port),
      OMC_PROXY_TRANSPARENT: '1',
    });
    expect(result.notice).toContain('Remote Control');
  });
});

describe('launchCommand with --headroom', () => {
  let root: string;
  let savedEnv: Record<string, string | undefined>;
  let proxies: ChildProcess[];
  const KEYS = [...SAVED_ENV_KEYS, 'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'OMC_TEAM_MULTIPLEXER', 'OMC_PROFILES_DIR'] as const;

  beforeEach(() => {
    savedEnv = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    root = mkdtempSync(join(tmpdir(), 'omc-headroom-wiring-'));
    process.env.OMC_HOME = join(root, 'omc-home');
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    process.env.OMC_TEAM_MULTIPLEXER = 'tmux';
    process.env.OMC_HEADROOM = '1';
    process.env.ANTHROPIC_API_KEY = 'test-key';
    for (const key of ['ANTHROPIC_BASE_URL', 'OMC_PROXY_TRANSPARENT', 'OMC_ALLOW_LOOPBACK_PROXY_PORT', 'CLAUDECODE']) {
      delete process.env[key];
    }
    claudeCalls.length = 0;
    proxies = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const child of proxies) child.kill('SIGTERM');
    for (const key of KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('strips --headroom before claude sees the arguments and exports the proxy variables', async () => {
    const port = await freePort();
    const proxy = await startFakeProxy(port);
    proxies.push(proxy);
    writeState(proxy.pid as number, port);

    await launchCommand(['--headroom', 'hello']);

    expect(claudeCalls).toHaveLength(1);
    expect(claudeCalls[0].args).toEqual(['hello']);
    expect(claudeCalls[0].env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${port}`);
    expect(claudeCalls[0].env.OMC_ALLOW_LOOPBACK_PROXY_PORT).toBe(String(port));
    expect(claudeCalls[0].env.OMC_PROXY_TRANSPARENT).toBe('1');
    expect(process.env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${port}`);
  });

  it('exits 1 and starts no claude when the proxy is not running', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(launchCommand(['--headroom', 'hello'])).rejects.toThrow('exit 1');

    expect(exit).toHaveBeenCalledWith(1);
    expect(errors.mock.calls.map((call) => call.join(' ')).join('\n')).toContain('not running');
    expect(claudeCalls).toEqual([]);
    expect(process.env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it('a --profile launch does not take the gate switch from the default settings.json', async () => {
    mkdirSync(join(root, 'claude'), { recursive: true });
    writeFileSync(join(root, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_HEADROOM: '1' } }));
    mkdirSync(join(root, 'profiles', 'xx'), { recursive: true });
    process.env.OMC_PROFILES_DIR = join(root, 'profiles');
    delete process.env.OMC_HEADROOM;
    const { launch, settings } = await importLaunchFromSettings();
    expect(settings.loadedFromSettings.get('OMC_HEADROOM')).toBe('1');
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(launch.launchCommand(['--headroom', '--profile', 'xx', 'hello'])).rejects.toThrow('exit 1');

    expect(exit).toHaveBeenCalledWith(1);
    expect(errors.mock.calls.map((call) => call.join(' ')).join('\n')).toContain('--headroom needs OMC_HEADROOM=1');
    expect(claudeCalls).toEqual([]);
  });

  it('claude started by launch gets no switch that only the default settings.json sets', async () => {
    mkdirSync(join(root, 'claude'), { recursive: true });
    writeFileSync(join(root, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_HEADROOM: '1' } }));
    delete process.env.OMC_HEADROOM;
    const { launch, settings } = await importLaunchFromSettings();
    expect(settings.loadedFromSettings.get('OMC_HEADROOM')).toBe('1');

    await launch.launchCommand(['hello']);

    expect(claudeCalls).toHaveLength(1);
    expect(claudeCalls[0].env.OMC_HEADROOM).toBeUndefined();
  });
});

describe('--headroom variables reach the tmux shell', () => {
  it('exports the loopback base URL, the port allowance and the transparent marker in the tmux command', () => {
    const keys = ['ANTHROPIC_BASE_URL', 'OMC_ALLOW_LOOPBACK_PROXY_PORT', 'OMC_PROXY_TRANSPARENT'];
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:18787';
    process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT = '18787';
    process.env.OMC_PROXY_TRANSPARENT = '1';
    try {
      const command = buildTmuxClaudeCommand([]);
      expect(command).toContain('export ANTHROPIC_BASE_URL=');
      expect(command).toContain('export OMC_ALLOW_LOOPBACK_PROXY_PORT=');
      expect(command).toContain('export OMC_PROXY_TRANSPARENT=');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
