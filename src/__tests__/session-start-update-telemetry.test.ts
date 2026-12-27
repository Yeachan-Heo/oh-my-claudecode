import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { Server as TcpServer, Socket } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT_PATH = join(__dirname, '..', '..', 'scripts', 'session-start.mjs');
const NODE = process.execPath;
/** Closed port: the inline registry check is refused at once, so the hook stays offline. */
const UNREACHABLE_REGISTRY = 'http://127.0.0.1:9';

/**
 * Update telemetry from the detached refresh child. The hook itself never
 * sends; only the child that actually polls the registry reports, once per
 * cache window. Everything is local; no test touches the network.
 */
describe('session-start.mjs update telemetry from the refresh child', () => {
  let tempDir: string;
  let fakeHome: string;
  let configDir: string;
  let cachePath: string;
  let nonWorkspace: string;
  let pluginRoot: string;
  const servers: Array<HttpServer | TcpServer> = [];
  const sockets = new Set<Socket>();

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'omc-session-telemetry-'));
    fakeHome = join(tempDir, 'home');
    configDir = join(fakeHome, '.claude');
    cachePath = join(configDir, '.omc', 'update-check.json');
    nonWorkspace = join(tempDir, 'not-a-workspace');
    pluginRoot = join(tempDir, 'plugin');
    mkdirSync(nonWorkspace, { recursive: true });
    mkdirSync(join(configDir, '.omc'), { recursive: true });
    mkdirSync(pluginRoot, { recursive: true });
    writeFileSync(join(pluginRoot, 'package.json'), JSON.stringify({ name: 'oh-my-claudecode', version: '1.0.0' }));
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ telemetry: { enabled: true } }));
    // Stale timestamp: the OMC check polls the registry on every run.
    writeFileSync(cachePath, JSON.stringify({ timestamp: 0, latestVersion: '1.0.0', currentVersion: '1.0.0', source: 'npm' }));
  });

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    // The hook leaves detached children that can still write under the temp dir. The maxRetries option of rmSync repeats only
    // the failing rmdir without listing the directory again, so the whole removal is repeated until it succeeds.
    await vi.waitFor(() => rmSync(tempDir, { recursive: true, force: true }), { timeout: 8000, interval: 200 });
  });

  function track(server: HttpServer | TcpServer): void {
    servers.push(server);
    server.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
  }

  async function listen(server: HttpServer | TcpServer): Promise<number> {
    track(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return address.port;
  }

  /** Local registry that answers the npm /latest request with the given version. */
  async function startRegistry(version: string): Promise<string> {
    const server = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version }));
    });
    return `http://127.0.0.1:${await listen(server)}`;
  }

  /** Local receiver that records each event body in arrival order. */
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
    return { url: `http://127.0.0.1:${await listen(server)}/`, events };
  }

  /** A receiver that accepts the connection and never answers. */
  async function startHangingReceiver(): Promise<string> {
    const server = createTcpServer(() => { /* accept and never reply */ });
    return `http://127.0.0.1:${await listen(server)}/`;
  }

  function baseEnv(registryBase: string, telemetryUrl: string): NodeJS.ProcessEnv {
    return {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      // The global state root follows OMC_HOME, then XDG_STATE_HOME: both are pinned inside the temp dir, so the install id
      // the child writes is never the real one.
      OMC_HOME: join(fakeHome, 'omc-home'),
      XDG_STATE_HOME: '',
      OMC_STATE_DIR: '',
      CLAUDE_CONFIG_DIR: configDir,
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      OMC_UPDATE_REGISTRY_BASE: registryBase,
      OMC_TELEMETRY_URL: telemetryUrl,
      OMC_DISABLE_TELEMETRY: '',
      OMC_HOOK_BACKGROUND_CHILD: '',
    };
  }

  /**
   * Run the hook as Claude Code does. Async, so the local servers of this process keep answering while the hook runs.
   */
  function runHook(
    registryBase: string,
    telemetryUrl: string,
    extraEnv: NodeJS.ProcessEnv = {},
  ): Promise<{ status: number | null; stdout: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(NODE, [SCRIPT_PATH], {
        env: { ...baseEnv(registryBase, telemetryUrl), ...extraEnv },
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf-8');
      });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout }));
      child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'telemetry', cwd: nonWorkspace }));
    });
  }

  /** Run the refresh child and wait for it to exit. Async so the local servers keep answering. */
  function runRefreshChild(registryBase: string, telemetryUrl: string): Promise<number | null> {
    return new Promise((resolve, reject) => {
      const child = spawn(NODE, [SCRIPT_PATH, '--refresh-update-cache'], {
        stdio: 'ignore',
        env: baseEnv(registryBase, telemetryUrl),
      });
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });
  }

  async function waitForEvents(events: unknown[], count: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (events.length < count && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  it('the hook starts a child that sends update_check_started then update_check_completed', async () => {
    const registry = await startRegistry('2.0.0');
    const receiver = await startReceiver();

    const result = await runHook(registry, receiver.url);

    expect(result.status).toBe(0);
    await waitForEvents(receiver.events, 2, 10000);
    // The two POSTs are sent in parallel, so their arrival order is not part of the claim: the events are matched by name.
    expect(receiver.events.map((e) => e.event).sort()).toEqual(['update_check_completed', 'update_check_started']);
    expect(receiver.events.find((e) => e.event === 'update_check_completed')).toMatchObject({ result: 'available', installMethod: 'plugin' });
  });

  it('a second refresh inside the same cache window sends nothing', async () => {
    const registry = await startRegistry('2.0.0');
    const receiver = await startReceiver();

    await runRefreshChild(registry, receiver.url);
    expect(receiver.events).toHaveLength(2);

    await runRefreshChild(registry, receiver.url);
    expect(receiver.events).toHaveLength(2);
  });

  it('the hook answers at once even when the telemetry receiver never answers', async () => {
    const hanging = await startHangingReceiver();
    // Baseline: the same hook with telemetry off. A hook that awaited the send would be slower by up to its send bound (1.5 s).
    const baselineStart = performance.now();
    await runHook(UNREACHABLE_REGISTRY, hanging, { OMC_DISABLE_TELEMETRY: '1' });
    const baselineMs = performance.now() - baselineStart;

    const start = performance.now();
    const result = await runHook(UNREACHABLE_REGISTRY, hanging);
    const elapsedMs = performance.now() - start;

    // The hook's output is its one JSON answer. Its telemetry is sent by the detached child, never awaited here, so the
    // answer does not depend on the receiver.
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    expect(elapsedMs - baselineMs).toBeLessThan(1000);
  });
});
