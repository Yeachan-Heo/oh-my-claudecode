import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatchEvent } from '../types.js';
import { type WsLike, startSubscription } from '../websocket.js';

/**
 * Test-only client with the WebSocket surface the subscriptions use, over
 * node:net, so the subscription path runs on every Node version in CI.
 * Server frames are read as unmasked text frames; the client sends no frames.
 */
class TestWebSocket implements WsLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private readonly socket: Socket;

  constructor(url: string) {
    const target = new URL(url);
    const key = randomBytes(16).toString('base64');
    this.socket = connect(Number(target.port), target.hostname);
    let handshakeDone = false;
    let buffer = Buffer.alloc(0);
    this.socket.on('connect', () => {
      this.socket.write([
        `GET ${target.pathname || '/'} HTTP/1.1`,
        `Host: ${target.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'));
    });
    this.socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!handshakeDone) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        handshakeDone = true;
        buffer = buffer.subarray(end + 4);
        this.onopen?.({});
      }
      while (buffer.length >= 2) {
        const short = buffer[1] & 0x7f;
        const headerLength = short === 126 ? 4 : 2;
        if (buffer.length < headerLength) break;
        const length = short === 126 ? buffer.readUInt16BE(2) : short;
        if (buffer.length < headerLength + length) break;
        const opcode = buffer[0] & 0x0f;
        const payload = buffer.subarray(headerLength, headerLength + length);
        buffer = buffer.subarray(headerLength + length);
        if (opcode === 0x1) this.onmessage?.({ data: payload.toString('utf8') });
        if (opcode === 0x8) this.socket.end();
      }
    });
    this.socket.on('close', () => this.onclose?.({}));
    this.socket.on('error', () => this.onerror?.({}));
  }

  close(): void {
    this.socket.destroy();
  }
}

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
      { env: { GATE_WS_URL: 'ws://127.0.0.1:1/' }, emit: async (): Promise<'sent'> => 'sent', WebSocketCtor: null },
    );
    expect(subscription.state()).toBe('unsupported');
    subscription.close();
  });

  it('passes only filtered frames, projected, to an adapter with a cleared environment', async () => {
    const port = await serveFrames([
      JSON.stringify({ type: 'noise', id: 0 }),
      JSON.stringify({ type: 'gate', id: 1, token: 'do-not-forward' }),
      JSON.stringify({ type: 'other', id: 2 }),
    ]);
    const adapterFile = join(dir, 'adapter.mjs');
    const seenFile = join(dir, 'seen.txt');
    writeFileSync(adapterFile, ADAPTER_SOURCE);
    const events: WatchEvent[] = [];
    const emit = async (event: WatchEvent): Promise<'sent'> => {
      events.push(event);
      return 'sent';
    };

    const subscription = startSubscription(
      {
        name: 'gate',
        endpointEnv: 'GATE_WS_URL',
        filter: { pointer: '/type', value: 'gate' },
        projection: ['/id'],
        adapter: [process.execPath, adapterFile, seenFile],
      },
      { env: { GATE_WS_URL: `ws://127.0.0.1:${port}/` }, emit, WebSocketCtor: TestWebSocket },
    );

    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 15_000 });
    subscription.close();

    expect(events[0].event).toBe('ws-event');
    expect(events[0].detail).toContain('gate');
    const seen = readFileSync(seenFile, 'utf8').split('\n');
    expect(seen.filter((line) => line.startsWith('{'))).toEqual(['{"/id":1}']);
    expect(seen).toContain('no-home');
  });

  it('reports a repeated frame without an adapter id once within the window', async () => {
    const gate = JSON.stringify({ type: 'gate', id: 1 });
    const port = await serveFrames([gate, gate]);
    const adapterFile = join(dir, 'adapter.mjs');
    const seenFile = join(dir, 'seen.txt');
    writeFileSync(adapterFile, ADAPTER_SOURCE);
    const events: WatchEvent[] = [];
    const emit = async (event: WatchEvent): Promise<'sent'> => {
      events.push(event);
      return 'sent';
    };
    const subscription = startSubscription(
      {
        name: 'gate',
        endpointEnv: 'GATE_WS_URL',
        filter: { pointer: '/type', value: 'gate' },
        projection: ['/id'],
        adapter: [process.execPath, adapterFile, seenFile],
      },
      { env: { GATE_WS_URL: `ws://127.0.0.1:${port}/` }, emit, WebSocketCtor: TestWebSocket },
    );
    await vi.waitFor(() => expect(readFileSync(seenFile, 'utf8').split('\n').filter((line) => line.startsWith('{'))).toHaveLength(2), { timeout: 15_000 });
    // Both adapters have started. Wait for the first report, then let the second adapter exit before judging
    // the window: a repeated frame must not reach emit a second time.
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 15_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    subscription.close();
    expect(events).toHaveLength(1);
  });

  it('reports a repeated frame again when nothing delivered its first report', async () => {
    const gate = JSON.stringify({ type: 'gate', id: 1 });
    const port = await serveFrames([gate, gate]);
    const adapterFile = join(dir, 'adapter.mjs');
    const seenFile = join(dir, 'seen.txt');
    writeFileSync(adapterFile, ADAPTER_SOURCE);
    const events: WatchEvent[] = [];
    const outcomes: Array<'sent' | 'undelivered'> = ['undelivered', 'sent'];
    const emit = async (event: WatchEvent): Promise<'sent' | 'undelivered'> => {
      events.push(event);
      return outcomes.shift() ?? 'sent';
    };
    const subscription = startSubscription(
      {
        name: 'gate',
        endpointEnv: 'GATE_WS_URL',
        filter: { pointer: '/type', value: 'gate' },
        projection: ['/id'],
        adapter: [process.execPath, adapterFile, seenFile],
      },
      { env: { GATE_WS_URL: `ws://127.0.0.1:${port}/` }, emit, WebSocketCtor: TestWebSocket },
    );
    await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 15_000 });
    subscription.close();
  });

  it('takes the event id from the id the adapter returns', async () => {
    const port = await serveFrames([JSON.stringify({ type: 'gate', id: 1 })]);
    const adapterFile = join(dir, 'adapter-id.mjs');
    writeFileSync(adapterFile, "process.stdout.write(JSON.stringify({ type: 'gate', payload: { id: 1 }, id: 'gate-1' }));\n");
    const events: WatchEvent[] = [];
    const emit = async (event: WatchEvent): Promise<'sent'> => {
      events.push(event);
      return 'sent';
    };
    const subscription = startSubscription(
      {
        name: 'gate',
        endpointEnv: 'GATE_WS_URL',
        filter: { pointer: '/type', value: 'gate' },
        projection: ['/id'],
        adapter: [process.execPath, adapterFile],
      },
      { env: { GATE_WS_URL: `ws://127.0.0.1:${port}/` }, emit, WebSocketCtor: TestWebSocket },
    );
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 15_000 });
    subscription.close();
    expect(events[0].eventId).toBe('ws:gate:gate-1');
  });

  it('retries a connection that cannot be opened and a dropped one, waiting 1 s and then 2 s', () => {
    vi.useFakeTimers();
    try {
      let constructions = 0;
      const sockets: Array<{ onclose: ((event: unknown) => void) | null }> = [];
      class FlakySocket implements WsLike {
        onopen: ((event: unknown) => void) | null = null;
        onmessage: ((event: { data: unknown }) => void) | null = null;
        onclose: ((event: unknown) => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;

        constructor() {
          constructions += 1;
          if (constructions === 1) throw new Error('refused');
          sockets.push(this);
        }

        close(): void {
          this.onclose = null;
        }
      }
      const subscription = startSubscription(
        {
          name: 'gate',
          endpointEnv: 'GATE_WS_URL',
          filter: { pointer: '/type', value: 'gate' },
          projection: ['/id'],
          adapter: [process.execPath, '-e', ''],
        },
        { env: { GATE_WS_URL: 'ws://127.0.0.1:1/' }, emit: async (): Promise<'sent'> => 'sent', WebSocketCtor: FlakySocket, log: () => undefined },
      );
      vi.advanceTimersByTime(999);
      expect(constructions).toBe(1);
      vi.advanceTimersByTime(1);
      expect(constructions).toBe(2);
      sockets[0].onclose?.({});
      vi.advanceTimersByTime(1_999);
      expect(constructions).toBe(2);
      vi.advanceTimersByTime(1);
      expect(constructions).toBe(3);
      subscription.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
