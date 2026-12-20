import { createServer as createHttpServer } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { Server as TcpServer, Socket } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildEvent,
  emitUpdateTelemetry,
  flushUpdateTelemetry,
  sendEvent,
} from '../../scripts/lib/update-telemetry.mjs';

const ALLOWED_KEYS = ['schemaVersion', 'event', 'installId', 'occurredAt', 'result', 'installMethod'];
const INSTALL_ID = '6f1c2a4e-9b7d-4c3e-8a1f-2d5e7b9c0a11';
const FLUSH_BOUND_MS = 1500;
const FLUSH_MARGIN_MS = 1000;

function sampleEvent() {
  return buildEvent({
    event: 'update_check_completed',
    installId: INSTALL_ID,
    result: 'available',
    installMethod: 'npm',
    occurredAt: '2026-12-18T10:00:00.000Z',
  });
}

describe('update telemetry transport', () => {
  let tempDir: string;
  let configDir: string;
  let receiver: HttpServer | null = null;
  let hanging: TcpServer | null = null;
  const sockets = new Set<Socket>();

  function trackSockets(server: HttpServer | TcpServer): void {
    server.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'omc-telemetry-transport-'));
    configDir = join(tempDir, 'claude');
    mkdirSync(configDir, { recursive: true });
    vi.stubEnv('OMC_HOME', join(tempDir, 'omc-home'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('OMC_TELEMETRY_URL', '');
    vi.stubEnv('OMC_DISABLE_TELEMETRY', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    // A receiver that never answers keeps its socket open; destroy them so close() can finish.
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => (receiver ? receiver.close(() => resolve()) : resolve()));
    receiver = null;
    await new Promise<void>((resolve) => (hanging ? hanging.close(() => resolve()) : resolve()));
    hanging = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Local receiver on 127.0.0.1 that records every request body. */
  async function startReceiver(): Promise<{ url: string; bodies: string[] }> {
    const bodies: string[] = [];
    const server = createHttpServer((req, res) => {
      let data = '';
      req.on('data', (chunk) => { data += chunk; });
      req.on('end', () => {
        bodies.push(data);
        res.writeHead(204);
        res.end();
      });
    });
    receiver = server;
    trackSockets(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return { url: `http://127.0.0.1:${address.port}/`, bodies };
  }

  it('posts one JSON body with only the six allowlisted keys to a loopback endpoint', async () => {
    const { url, bodies } = await startReceiver();
    vi.stubEnv('OMC_TELEMETRY_URL', url);

    sendEvent(sampleEvent());
    await flushUpdateTelemetry();

    expect(bodies).toHaveLength(1);
    const body = JSON.parse(bodies[0]);
    expect(Object.keys(body).sort()).toEqual([...ALLOWED_KEYS].sort());
    expect(body.installId).toBe(INSTALL_ID);
  });

  it('sends nothing to a plain http endpoint on a non-loopback host', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubEnv('OMC_TELEMETRY_URL', 'http://collector.example.com/ingest');

    sendEvent(sampleEvent());
    await flushUpdateTelemetry();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sends nothing when no endpoint is configured', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    sendEvent(sampleEvent());
    await flushUpdateTelemetry();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reads telemetry.endpoint from the config file when the env var is unset', async () => {
    const { url, bodies } = await startReceiver();
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ telemetry: { enabled: true, endpoint: url } }));

    sendEvent(sampleEvent());
    await flushUpdateTelemetry();

    expect(bodies).toHaveLength(1);
  });

  it('keeps flush within the bound when the receiver accepts and never answers', async () => {
    const server = createTcpServer(() => { /* accept and never reply */ });
    hanging = server;
    trackSockets(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    vi.stubEnv('OMC_TELEMETRY_URL', `http://127.0.0.1:${address.port}/`);

    sendEvent(sampleEvent());
    const started = Date.now();
    await flushUpdateTelemetry();
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThanOrEqual(FLUSH_BOUND_MS + FLUSH_MARGIN_MS);
  });

  it('swallows network errors so a dead endpoint never throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('socket hang up'); }));
    vi.stubEnv('OMC_TELEMETRY_URL', 'https://collector.example.com/ingest');

    expect(() => sendEvent(sampleEvent())).not.toThrow();
    await expect(flushUpdateTelemetry()).resolves.toBeUndefined();
  });

  it('emits nothing while telemetry is disabled by config', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubEnv('OMC_TELEMETRY_URL', 'https://collector.example.com/ingest');
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ telemetry: { enabled: false } }));

    emitUpdateTelemetry({ event: 'update_check_started', installMethod: 'npm' });
    await flushUpdateTelemetry();

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
