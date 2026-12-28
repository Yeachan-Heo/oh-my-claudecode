import { createServer, type Server } from 'node:http';
import { type Duplex, PassThrough } from 'node:stream';
import { decode, encode } from '@msgpack/msgpack';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openFishSocket } from '../fish-wire.js';
import type { FishSocket } from '../stream-ports.js';
import { acceptWebSocket, connectWebSocket, WsConnection, websocketAccept } from '../ws.js';

const KEY = 'fake-key-for-tests';
const WRONG_KEY = 'fake-wrong-key';
const MODEL = 'fake-model';
const PATH = '/v1/tts/live';
const OP_BINARY = 0x2;
const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_CLOSE = 0x8;

let server: Server;
let base: string;
let serverSide: WsConnection | undefined;
let serverRaw: Duplex | undefined;
let seen: { path?: string; model?: string | string[] } = {};
const openClients: Array<{ close(): void }> = [];

describe('Fish socket over a local fake', () => {
  beforeEach(async () => {
    seen = {};
    server = createServer();
    server.on('upgrade', (request, socket, head) => {
      if (request.headers.authorization !== `Bearer ${KEY}`) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      seen = { path: request.url, model: request.headers.model };
      serverRaw = socket;
      serverSide = acceptWebSocket(request, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    for (const client of openClients.splice(0)) client.close();
    serverSide?.close();
    serverSide = undefined;
    serverRaw?.destroy();
    serverRaw = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends the key and the model in headers, on the path asked for', async () => {
    await openFish();
    expect(seen).toEqual({ path: PATH, model: MODEL });
  });

  it('carries a map with a small binary field both ways, byte for byte', async () => {
    await expectRoundTrip(16);
  });

  it('carries 100 KB of audio both ways, past the 16-bit length form', async () => {
    await expectRoundTrip(100_000);
  });

  it('joins a binary message that arrives in fragments', async () => {
    const fish = await openFish();
    const atClient = new Promise<Record<string, unknown>>((resolve) => fish.onMessage(resolve));
    const encoded = encode({ event: 'audio', audio: audioBytes(70_000) });
    const raw = rawSocket();
    raw.write(serverFrame(false, OP_BINARY, encoded.subarray(0, 40_000)));
    raw.write(serverFrame(false, OP_CONTINUATION, encoded.subarray(40_000, 60_000)));
    raw.write(serverFrame(true, OP_CONTINUATION, encoded.subarray(60_000)));
    const reply = await atClient;
    expect(Buffer.from(reply.audio as Uint8Array).equals(Buffer.from(audioBytes(70_000)))).toBe(true);
  });

  it('closes with an error on a broken frame and does not throw', async () => {
    await expectBrokenFrameCloses(Uint8Array.of(0xc1));
  });

  it('closes with an error on a valid MessagePack value that is not a map', async () => {
    await expectBrokenFrameCloses(encode([1, 2]));
  });

  it('reports onClose when the server closes the socket', async () => {
    const fish = await openFish();
    const closed = new Promise<void>((resolve) => fish.onClose(resolve));
    sideOf().close();
    await closed;
  });

  it('calls onClose once when the server closed the socket before onClose was added', async () => {
    const fish = await openFish();
    sideOf().close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    let calls = 0;
    fish.onClose(() => {
      calls += 1;
    });
    await waitFor(() => calls > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
  });

  it('rejects with the HTTP status when the upgrade is refused, and the key is in no error text', async () => {
    const message = await openFishSocket(WRONG_KEY, base)(PATH, MODEL).then(
      () => '',
      (error: Error) => error.message,
    );
    expect(message).toBe('websocket refused with HTTP 401');
    expect(message).not.toContain(WRONG_KEY);
  });

  it('delivers a binary frame as text on a connection with no binary listener, as before', async () => {
    const client = await connectWebSocket(`${base}/`, { Authorization: `Bearer ${KEY}` });
    openClients.push(client);
    await waitFor(() => serverSide !== undefined);
    const atServer = new Promise<string>((resolve) => sideOf().once('message', resolve));
    client.sendBinary(Buffer.from('hello'));
    expect(await atServer).toBe('hello');
  });
});

async function openFish(): Promise<FishSocket> {
  const fish = await openFishSocket(KEY, base)(PATH, MODEL);
  openClients.push(fish);
  return fish;
}

/** The server side of the connection. The upgrade handler sets it before the client's connect resolves. */
function sideOf(): WsConnection {
  if (serverSide === undefined) throw new Error('the server did not take the upgrade');
  return serverSide;
}

function rawSocket(): Duplex {
  if (serverRaw === undefined) throw new Error('the server did not take the upgrade');
  return serverRaw;
}

async function expectRoundTrip(size: number): Promise<void> {
  const fish = await openFish();
  const side = sideOf();
  const audio = audioBytes(size);
  const atServer = new Promise<Record<string, unknown>>((resolve) => {
    side.once('binary', (bytes: Buffer) => resolve(decode(bytes) as Record<string, unknown>));
  });
  const atClient = new Promise<Record<string, unknown>>((resolve) => fish.onMessage(resolve));

  fish.send({ event: 'audio', audio });
  const received = await atServer;
  expect(received.event).toBe('audio');
  expect(Buffer.from(received.audio as Uint8Array).equals(Buffer.from(audio))).toBe(true);

  side.sendBinary(encode({ event: 'audio', audio }));
  const reply = await atClient;
  expect(Buffer.from(reply.audio as Uint8Array).equals(Buffer.from(audio))).toBe(true);
}

async function expectBrokenFrameCloses(payload: Uint8Array): Promise<void> {
  const fish = await openFish();
  let delivered = 0;
  fish.onMessage(() => {
    delivered += 1;
  });
  const closed = new Promise<void>((resolve) => fish.onClose(resolve));
  const captured: Buffer[] = [];
  rawSocket().on('data', (chunk: Buffer) => captured.push(chunk));

  rawSocket().write(serverFrame(true, OP_BINARY, payload));
  await closed;
  await waitFor(() => Buffer.concat(captured).length >= 8);

  const bytes = Buffer.concat(captured);
  expect(bytes[0]).toBe(0x88); // a final close frame from the client
  expect(closeCode(bytes)).toBe(1007);
  expect(delivered).toBe(0);
}

/** Reads the code of the client's close frame: two payload bytes, masked with the four bytes after the header. */
function closeCode(frame: Buffer): number {
  return ((frame[6] ^ frame[2]) << 8) | (frame[7] ^ frame[3]);
}

/** One unmasked frame, as a server sends it. */
function serverFrame(fin: boolean, opcode: number, payload: Uint8Array): Buffer {
  const size = payload.length < 126 ? 2 : payload.length < 65536 ? 4 : 10;
  const header = Buffer.alloc(size);
  header[0] = (fin ? 0x80 : 0) | opcode;
  if (size === 2) {
    header[1] = payload.length;
  } else if (size === 4) {
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

function audioBytes(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 31 + 7) & 0xff);
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A server that answers the upgrade with 101 and sends `frames` in the same write, so they arrive as one packet. */
async function serverSendingWithHandshake(frames: Buffer[]): Promise<{ base: string; stop: () => Promise<void> }> {
  const handshakeServer = createServer();
  const sockets: Duplex[] = [];
  handshakeServer.on('upgrade', (request, socket) => {
    sockets.push(socket);
    const accept = websocketAccept(String(request.headers['sec-websocket-key']));
    const answer = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n');
    socket.write(Buffer.concat([Buffer.from(answer), ...frames]));
  });
  await new Promise<void>((resolve) => handshakeServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (handshakeServer.address() as { port: number }).port;
  return {
    base: `ws://127.0.0.1:${port}`,
    stop: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        handshakeServer.close(() => resolve());
      }),
  };
}

describe('WsConnection when the peer ends before start', () => {
  it('delivers the messages received before start, then reports close once', async () => {
    const socket = new PassThrough();
    const connection = new WsConnection(socket, true);
    const received: string[] = [];
    let closes = 0;
    connection.on('message', (text: string) => received.push(text));
    connection.on('close', () => {
      closes += 1;
    });
    socket.write(serverFrame(true, OP_TEXT, Buffer.from('first')));
    socket.write(serverFrame(true, OP_TEXT, Buffer.from('second')));
    socket.end();
    await new Promise((resolve) => setImmediate(resolve));
    expect(connection.isOpen).toBe(false);
    expect(closes).toBe(0);

    connection.start();
    expect(received).toEqual(['first', 'second']);
    expect(closes).toBe(1);
  });
});

describe('connectWebSocket when frames come with the handshake', () => {
  it('delivers messages that arrive in the same packet as the 101 answer, in order', async () => {
    const server = await serverSendingWithHandshake([
      serverFrame(true, OP_TEXT, Buffer.from('first')),
      serverFrame(true, OP_TEXT, Buffer.from('second')),
    ]);
    try {
      const client = await connectWebSocket(`${server.base}/`);
      const received: string[] = [];
      client.on('message', (text: string) => received.push(text));
      await waitFor(() => received.length === 2);
      expect(received).toEqual(['first', 'second']);
      client.close();
    } finally {
      await server.stop();
    }
  });

  it('reports close for a close frame that arrives in the same packet as the 101 answer', async () => {
    const server = await serverSendingWithHandshake([serverFrame(true, OP_CLOSE, Buffer.from([0x03, 0xe8]))]);
    try {
      const client = await connectWebSocket(`${server.base}/`);
      const closed = new Promise<void>((resolve) => client.on('close', () => resolve()));
      await closed;
    } finally {
      await server.stop();
    }
  });
});
