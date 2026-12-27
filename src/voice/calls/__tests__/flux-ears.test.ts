import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fluxEars } from '../flux-ears.js';
import type { Ears, EarsEvents } from '../stream-ports.js';
import { acceptWebSocket, type WsConnection } from '../ws.js';

const KEY = 'secret-key-123';
const LISTEN_PATH =
  '/v2/listen?model=flux-general-multi-v1.5&language_hint=pl&encoding=mulaw&sample_rate=8000&eot_threshold=0.7&eager_eot_threshold=0.4';
const CLOSE_STREAM = JSON.stringify({ type: 'CloseStream' });

interface Recorder {
  calls: string[];
  events: EarsEvents;
}

let server: Server;
let port: number;
let serverSide: WsConnection | undefined;
let serverClosed: boolean;
let upgradePath: string;
let upgradeAuthorization: string;
let binaryFrames: Buffer[];
let texts: string[];
let opened: Ears[];

function recorder(): Recorder {
  const calls: string[] = [];
  return {
    calls,
    events: {
      started: () => {
        calls.push('started');
      },
      likelyEnded: (text) => {
        calls.push(`likelyEnded:${text}`);
      },
      resumed: () => {
        calls.push('resumed');
      },
      ended: (text) => {
        calls.push(`ended:${text}`);
      },
      dropped: () => {
        calls.push('dropped');
      },
      failed: (reason) => {
        calls.push(`failed:${reason}`);
      },
    },
  };
}

function peer(): WsConnection {
  if (!serverSide) throw new Error('no connection on the fake server');
  return serverSide;
}

function turn(event: string, transcript: string): string {
  return JSON.stringify({ type: 'TurnInfo', event, transcript });
}

async function waitUntil(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Lets a frame already on its way reach the client before a negative check. */
function settle(): Promise<void> {
  return sleep(100);
}

async function openEars(rec: Recorder, idleTimeoutMs = 5000): Promise<Ears> {
  const ears = await fluxEars(KEY, { baseUrl: `ws://127.0.0.1:${port}`, idleTimeoutMs })('pl-PL', rec.events);
  opened.push(ears);
  return ears;
}

function listen(target: Server): Promise<number> {
  return new Promise((resolve) => target.listen(0, '127.0.0.1', () => resolve((target.address() as { port: number }).port)));
}

describe('fluxEars', () => {
  beforeEach(async () => {
    serverSide = undefined;
    serverClosed = false;
    binaryFrames = [];
    texts = [];
    opened = [];
    server = createServer();
    server.on('upgrade', (request: IncomingMessage, socket, head) => {
      upgradePath = request.url ?? '';
      upgradeAuthorization = String(request.headers.authorization);
      serverSide = acceptWebSocket(request, socket, head);
      serverSide?.on('binary', (bytes: Buffer) => binaryFrames.push(bytes));
      serverSide?.on('message', (text: string) => texts.push(text));
      serverSide?.on('close', () => {
        serverClosed = true;
      });
    });
    port = await listen(server);
  });

  afterEach(async () => {
    for (const ears of opened) ears.close();
    serverSide?.close();
    serverSide = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('opens the listen address with the primary language and the token', async () => {
    await openEars(recorder());
    expect(upgradePath).toBe(LISTEN_PATH);
    expect(upgradeAuthorization).toBe(`Token ${KEY}`);
  });

  it('joins 20 ms pieces into 80 ms frames in order', async () => {
    const ears = await openEars(recorder());
    for (let i = 0; i < 8; i += 1) ears.hear(new Uint8Array(160).fill(i));
    await waitUntil(() => binaryFrames.length === 2);
    expect(binaryFrames.map((frame) => frame.length)).toEqual([640, 640]);
    const expected = Buffer.concat(Array.from({ length: 8 }, (_, i) => Buffer.alloc(160, i)));
    expect(Buffer.concat(binaryFrames)).toEqual(expected);
  });

  it('keeps every byte in order and sends the short tail on close', async () => {
    const input = [Buffer.alloc(50, 1), Buffer.alloc(300, 2), Buffer.alloc(290, 3), Buffer.alloc(100, 4)];
    const ears = await openEars(recorder());
    for (const piece of input) ears.hear(piece);
    ears.close();
    await waitUntil(() => texts.includes(CLOSE_STREAM));
    expect(binaryFrames.map((frame) => frame.length)).toEqual([640, 100]);
    expect(Buffer.concat(binaryFrames)).toEqual(Buffer.concat(input));
  });

  it('reports each turn event and ignores the rest', async () => {
    const rec = recorder();
    await openEars(rec);
    peer().send(JSON.stringify({ type: 'Connected', request_id: 'r1' }));
    peer().send(turn('StartOfTurn', ''));
    peer().send(turn('Update', 'dzień'));
    peer().send(turn('EagerEndOfTurn', 'Dzień dobry'));
    peer().send(turn('TurnResumed', ''));
    peer().send(turn('EndOfTurn', ' Dzień dobry, jak mija dzień '));
    await waitUntil(() => rec.calls.length === 4);
    expect(rec.calls).toEqual(['started', 'likelyEnded:Dzień dobry', 'resumed', 'ended:Dzień dobry, jak mija dzień']);
  });

  it('drops a line whose end has no words', async () => {
    const rec = recorder();
    await openEars(rec);
    peer().send(turn('StartOfTurn', ''));
    peer().send(turn('EndOfTurn', '   '));
    await waitUntil(() => rec.calls.length === 2);
    expect(rec.calls).toEqual(['started', 'dropped']);
  });

  it('reports nothing after close()', async () => {
    const rec = recorder();
    const ears = await openEars(rec);
    ears.close();
    peer().send(turn('EndOfTurn', 'late words'));
    await waitUntil(() => serverClosed);
    await settle();
    expect(rec.calls).toEqual([]);
  });

  it('reports a server error once and without the key', async () => {
    const rec = recorder();
    await openEars(rec);
    peer().send(JSON.stringify({ type: 'Error', description: `bad audio, key ${KEY}` }));
    peer().close();
    await waitUntil(() => rec.calls.length > 0);
    await settle();
    expect(rec.calls).toEqual(['failed:Deepgram error: bad audio, key [key]']);
    expect(rec.calls[0]).not.toContain(KEY);
  });

  it('reports a connection closed by the server once', async () => {
    const rec = recorder();
    await openEars(rec);
    peer().close();
    await waitUntil(() => rec.calls.length > 0);
    await settle();
    expect(rec.calls).toEqual(['failed:Deepgram connection closed']);
  });

  it('rejects a refused connection with the status and without the key', async () => {
    const refusing = createServer((_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(401);
      response.end();
    });
    const refusedPort = await listen(refusing);
    try {
      const open = fluxEars(KEY, { baseUrl: `ws://127.0.0.1:${refusedPort}` });
      const error = await open('pl-PL', recorder().events).then(
        () => undefined,
        (reason: unknown) => reason as Error,
      );
      expect(error?.message).toBe('websocket refused with HTTP 401');
      expect(error?.message).not.toContain(KEY);
    } finally {
      await new Promise<void>((resolve) => refusing.close(() => resolve()));
    }
  });

  it('fails once when Flux stays silent while audio is sent', async () => {
    const rec = recorder();
    const ears = await openEars(rec, 200);
    // Audio keeps flowing for about a second; the first failure comes at about 200 ms and later audio is ignored.
    for (let i = 0; i < 40; i += 1) {
      ears.hear(new Uint8Array(160).fill(1));
      await sleep(25);
    }
    await waitUntil(() => serverClosed);
    await settle();
    expect(rec.calls).toEqual(['failed:Deepgram sent nothing for 200 ms while audio was sent']);
  });

  it('does not fail while Flux keeps sending updates', async () => {
    const rec = recorder();
    const ears = await openEars(rec, 300);
    for (let i = 0; i < 40; i += 1) {
      ears.hear(new Uint8Array(160).fill(1));
      if (i % 4 === 0) peer().send(turn('Update', 'dzień'));
      await sleep(25);
    }
    await settle();
    expect(rec.calls).toEqual([]);
  });

  it('does not fail while no audio is sent', async () => {
    const rec = recorder();
    await openEars(rec, 100);
    await sleep(300);
    expect(rec.calls).toEqual([]);
  });

  it('skips malformed messages without throwing', async () => {
    const rec = recorder();
    await openEars(rec);
    peer().send('not json {');
    peer().send('[1, 2]');
    peer().send('null');
    peer().send(turn('EndOfTurn', 'ok'));
    await waitUntil(() => rec.calls.length === 1);
    await settle();
    expect(rec.calls).toEqual(['ended:ok']);
  });
});
