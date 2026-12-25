import { createServer as createHttpServer } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { Server as TcpServer, Socket } from 'node:net';
import { execSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: vi.fn(),
  // performUpdate runs the update-reconcile child through spawnSync; a fake success keeps the real omc from running.
  spawnSync: vi.fn(() => ({ status: 0, signal: null, output: [], pid: 0, stdout: '', stderr: '' })),
}));

const realFetch = globalThis.fetch;
const ENV_NAMES = [
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_SESSION_ID',
  'CLAUDECODE_SESSION_ID',
  'OMC_TELEMETRY_URL',
  'OMC_DISABLE_TELEMETRY',
] as const;

type Updater = typeof import('../features/auto-update.js');

describe('update telemetry wiring in auto-update', () => {
  let tempDir: string;
  let configDir: string;
  let updater: Updater;
  let receiver: HttpServer | null = null;
  let hanging: TcpServer | null = null;
  const sockets = new Set<Socket>();

  function trackSockets(server: HttpServer | TcpServer): void {
    server.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
  }

  /** Local receiver that records each body and the order it arrived in. */
  async function startReceiver(): Promise<{ url: string; events: Array<Record<string, unknown>> }> {
    const events: Array<Record<string, unknown>> = [];
    const server = createHttpServer((req, res) => {
      let data = '';
      req.on('data', (chunk) => { data += chunk; });
      req.on('end', () => {
        events.push(JSON.parse(data));
        res.writeHead(204);
        res.end();
      });
    });
    receiver = server;
    trackSockets(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return { url: `http://127.0.0.1:${address.port}/`, events };
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'omc-telemetry-wiring-'));
    configDir = join(tempDir, 'claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, '.omc-version.json'),
      JSON.stringify({ version: '1.0.0', installedAt: '2026-12-01T00:00:00.000Z', installMethod: 'npm' }),
    );
    vi.stubEnv('HOME', tempDir);
    vi.stubEnv('USERPROFILE', tempDir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('OMC_HOME', join(tempDir, 'omc-home'));
    for (const name of ENV_NAMES) vi.stubEnv(name, '');
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const href = String(input);
      if (href.startsWith('https://api.github.com/')) {
        return Response.json({ tag_name: 'v2.0.0', name: 'v2.0.0', body: '', published_at: '', html_url: '', prerelease: false, draft: false });
      }
      return realFetch(input, init);
    }));
    vi.mocked(execSync).mockReset().mockReturnValue(JSON.stringify({
      dependencies: { 'oh-my-claude-sisyphus': { version: '1.0.0' } },
    }));
    vi.resetModules();
    updater = await import('../features/auto-update.js');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => (receiver ? receiver.close(() => resolve()) : resolve()));
    receiver = null;
    await new Promise<void>((resolve) => (hanging ? hanging.close(() => resolve()) : resolve()));
    hanging = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  function enableTelemetry(endpoint: string): void {
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ telemetry: { enabled: true, endpoint } }));
  }

  it('sends nothing while telemetry is off, even when an endpoint is set', async () => {
    const { url, events } = await startReceiver();
    vi.stubEnv('OMC_TELEMETRY_URL', url);

    await updater.checkForUpdates();

    expect(events).toHaveLength(0);
  });

  it('reports update_check_started then update_check_completed with the installed method', async () => {
    const { url, events } = await startReceiver();
    enableTelemetry(url);

    const result = await updater.checkForUpdates();

    expect(result.updateAvailable).toBe(true);
    // The two POSTs run in parallel: the order of arrival is not claimed, the events are picked by name.
    expect(events.map((e) => e.event).sort()).toEqual(['update_check_completed', 'update_check_started']);
    const completed = events.find((e) => e.event === 'update_check_completed');
    const started = events.find((e) => e.event === 'update_check_started');
    expect(completed).toMatchObject({ result: 'available', installMethod: 'npm', installId: expect.any(String) });
    expect(started?.installId).toBe(completed?.installId);
  });

  it('reports a failed install before performUpdate returns', async () => {
    const { url, events } = await startReceiver();
    enableTelemetry(url);
    vi.mocked(execSync).mockImplementation((command: string) => {
      if (String(command).startsWith('npm install')) throw new Error('npm failed');
      return JSON.stringify({ dependencies: { 'oh-my-claude-sisyphus': { version: '1.0.0' } } });
    });

    const result = await updater.performUpdate({ verbose: false });

    expect(result.success).toBe(false);
    expect(events.map((e) => e.event).sort()).toEqual(['update_install_failed', 'update_install_started']);
    expect(events.find((e) => e.event === 'update_install_failed')).toMatchObject({ result: 'failed', installMethod: 'npm' });
  });

  it('reports a blocked in-session install as update_install_failed with blocked_plugin_session', async () => {
    const { url, events } = await startReceiver();
    enableTelemetry(url);
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', join(tempDir, 'plugin'));
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');

    const result = await updater.performUpdate({ verbose: false });

    expect(result.success).toBe(false);
    expect(events.map((e) => e.event).sort()).toEqual(['update_install_failed', 'update_install_started']);
    expect(events.find((e) => e.event === 'update_install_failed')).toMatchObject({ result: 'blocked_plugin_session' });
  });

  it('returns from a background call without waiting on a receiver that never answers', async () => {
    const server = createTcpServer(() => { /* accept and never reply */ });
    hanging = server;
    trackSockets(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    enableTelemetry(`http://127.0.0.1:${address.port}/`);

    const started = Date.now();
    await updater.checkForUpdates({ background: true });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1000);
  });
});
