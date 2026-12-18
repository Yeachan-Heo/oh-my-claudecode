import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatchEvent } from '../types.js';
import { startSubscription } from '../websocket.js';

const hasGlobalWebSocket = typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'function';

const ADAPTER_SOURCE = `import { readFileSync, appendFileSync } from 'node:fs';
const seenFile = process.argv[2];
const input = readFileSync(0, 'utf8');
appendFileSync(seenFile, input + '\\n' + ('HOME' in process.env ? 'home' : 'no-home') + '\\n');
process.stdout.write(JSON.stringify({ type: 'gate', payload: { id: 1 } }));
`;

let dir: string;
let server: Server | undefined;
let sockets: Duplex[];

function textFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const header = payload.length < 126
    ? Buffer.from([0x81, payload.length])
    : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

function serveFrames(frames: string[]): Promise<number> {
  server = createServer();
  server.on('upgrade', (request: IncomingMessage, socket: Duplex) => {
    sockets.push(socket);
    const key = request.headers['sec-websocket-key'] as string;
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));
    for (const frame of frames) socket.write(textFrame(frame));
  });
  return new Promise((resolve) => {
    server?.listen(0, '127.0.0.1', () => resolve((server?.address() as AddressInfo).port));
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-ws-'));
  sockets = [];
});

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('event-watch websocket subscriptions', () => {
  it('reports unsupported when the runtime has no WebSocket and keeps running', () => {
    const subscription = startSubscription(
      {
        name: 'gate',
        endpointEnv: 'GATE_WS_URL',
        filter: { pointer: '/type', value: 'gate' },
        projection: ['/id'],
        adapter: [process.execPath, '-e', ''],
      },
      { env: { GATE_WS_URL: 'ws://127.0.0.1:1/' }, emit: async () => true, WebSocketCtor: null },
    );
    expect(subscription.state()).toBe('unsupported');
    subscription.close();
  });

  it.skipIf(!hasGlobalWebSocket)('passes only filtered frames, projected, to an adapter with a cleared environment', async () => {
    const port = await serveFrames([
      JSON.stringify({ type: 'noise', id: 0 }),
      JSON.stringify({ type: 'gate', id: 1, token: 'do-not-forward' }),
      JSON.stringify({ type: 'other', id: 2 }),
    ]);
    const adapterFile = join(dir, 'adapter.mjs');
    const seenFile = join(dir, 'seen.txt');
    writeFileSync(adapterFile, ADAPTER_SOURCE);
    const events: WatchEvent[] = [];
    const emit = async (event: WatchEvent): Promise<unknown> => {
      events.push(event);
      return true;
    };

    const subscription = startSubscription(
      {
        name: 'gate',
        endpointEnv: 'GATE_WS_URL',
        filter: { pointer: '/type', value: 'gate' },
        projection: ['/id'],
        adapter: [process.execPath, adapterFile, seenFile],
      },
      { env: { GATE_WS_URL: `ws://127.0.0.1:${port}/` }, emit },
    );

    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 15_000 });
    subscription.close();

    expect(events[0].event).toBe('ws-event');
    expect(events[0].detail).toContain('gate');
    const seen = readFileSync(seenFile, 'utf8').split('\n');
    expect(seen.filter((line) => line.startsWith('{'))).toEqual(['{"/id":1}']);
    expect(seen).toContain('no-home');
  });
});
