import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { createConnection } from 'node:net';
import { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acceptWebSocket, connectWebSocket, websocketAccept, type WsConnection } from '../ws.js';
import {
  bytesToPcm16,
  downsample24To8,
  pcm16ToBytes,
  pcm16ToUlaw,
  ulawDecodeSample,
  ulawEncodeSample,
  ulawToPcm16,
  upsample8To24,
} from '../ulaw.js';

describe('G.711 mu-law', () => {
  it('decodes the reference values of the extremes and of silence', () => {
    expect(ulawDecodeSample(0xff)).toBe(0);
    expect(ulawDecodeSample(0x7f)).toBe(0);
    expect(ulawDecodeSample(0x00)).toBe(-32124);
    expect(ulawDecodeSample(0x80)).toBe(32124);
  });

  it('encodes silence as 0xff and clips the loudest samples', () => {
    expect(ulawEncodeSample(0)).toBe(0xff);
    expect(ulawEncodeSample(40000)).toBe(ulawEncodeSample(32635));
    expect(ulawEncodeSample(-40000)).toBe(ulawEncodeSample(-32635));
  });

  it('round-trips every code except the negative zero, which decodes to silence', () => {
    for (let code = 0; code < 256; code += 1) {
      if (code === 0x7f) continue;
      expect(ulawEncodeSample(ulawDecodeSample(code))).toBe(code);
    }
  });

  it('keeps the byte count when it goes between bytes and samples', () => {
    const bytes = Uint8Array.from([0xff, 0x80, 0x00]);
    expect(ulawToPcm16(bytes)).toHaveLength(3);
    expect(Array.from(pcm16ToUlaw(ulawToPcm16(bytes)))).toEqual(Array.from(bytes));
  });
});

describe('resampling between 8 kHz and 24 kHz', () => {
  it('triples the length going up and keeps a constant signal constant', () => {
    const flat = new Int16Array([1000, 1000, 1000, 1000]);
    const up = upsample8To24(flat);
    expect(up).toHaveLength(12);
    expect(Array.from(up)).toEqual(new Array(12).fill(1000));
    expect(Array.from(downsample24To8(up))).toEqual([1000, 1000, 1000, 1000]);
  });

  it('interpolates between neighbours and drops a trailing partial group on the way down', () => {
    expect(Array.from(upsample8To24(new Int16Array([0, 300])))).toEqual([0, 100, 200, 300, 300, 300]);
    expect(Array.from(downsample24To8(new Int16Array([3, 6, 9, 12, 15])))).toEqual([6]);
  });

  it('reads and writes little-endian 16-bit samples', () => {
    const samples = new Int16Array([1, -2]);
    const bytes = pcm16ToBytes(samples);
    expect(Array.from(bytes)).toEqual([1, 0, 254, 255]);
    expect(Array.from(bytesToPcm16(bytes))).toEqual([1, -2]);
  });
});

describe('WebSocket framing', () => {
  let server: Server;
  let port: number;
  let serverSide: WsConnection | undefined;

  beforeEach(async () => {
    server = createServer();
    server.on('upgrade', (request, socket, head) => {
      serverSide = acceptWebSocket(request, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    serverSide?.close();
    serverSide = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('computes the accept key of RFC 6455', () => {
    expect(websocketAccept('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  it('carries text both ways, masked from the client and not from the server', async () => {
    const client = await connectWebSocket(`ws://127.0.0.1:${port}/voice/media/abc`);
    const received = new Promise<string>((resolve) => {
      client.once('message', (text: string) => resolve(text));
    });
    await waitFor(() => serverSide !== undefined);
    const serverReceived = new Promise<string>((resolve) => {
      serverSide?.once('message', (text: string) => resolve(text));
    });
    client.send('{"event":"connected"}');
    expect(await serverReceived).toBe('{"event":"connected"}');
    serverSide?.send('{"event":"media"}');
    expect(await received).toBe('{"event":"media"}');
    client.close();
  });

  it('carries a long message across the 16-bit length form', async () => {
    const client = await connectWebSocket(`ws://127.0.0.1:${port}/`);
    await waitFor(() => serverSide !== undefined);
    const long = 'x'.repeat(70_000);
    const serverReceived = new Promise<string>((resolve) => {
      serverSide?.once('message', (text: string) => resolve(text));
    });
    client.send(long);
    expect((await serverReceived).length).toBe(70_000);
    client.close();
  });

  it('refuses a handshake without the websocket headers', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, path: '/', headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
      request.on('response', (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on('upgrade', () => reject(new Error('upgraded without a key')));
      request.on('error', reject);
      request.end();
    });
    expect(status).toBe(400);
  });

  it('ends the connection when the peer sends FIN without a close frame', async () => {
    const raw = createConnection({ host: '127.0.0.1', port });
    await new Promise<void>((resolve) => raw.once('connect', () => resolve()));
    raw.write(
      'GET /voice/media/abc HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    await waitFor(() => serverSide !== undefined);
    const side = serverSide as WsConnection;
    const closed = new Promise<void>((resolve) => side.once('close', () => resolve()));
    raw.end();
    await closed;
    expect(side.isOpen).toBe(false);
  });

  it('does not announce a close on a connection that is still open after start', async () => {
    const connection = accept(fakeSocket(), Buffer.alloc(0));
    const events: string[] = [];
    connection.on('close', () => events.push('close'));
    await nextTurn();
    expect(connection.isOpen).toBe(true);
    expect(events).toEqual([]);
  });

  it('delivers the messages that came before the peer ended, then announces the close once', async () => {
    const socket = fakeSocket();
    socket.push(null);
    const connection = accept(socket, Buffer.concat([maskedText('first'), maskedText('second')]));
    const events: string[] = [];
    connection.on('message', (text: string) => events.push(`message:${text}`));
    connection.on('close', () => events.push('close'));
    await nextTurn();
    expect(events).toEqual(['message:first', 'message:second', 'close']);
    expect(connection.isOpen).toBe(false);
  });

  it('refuses a plain ws address that is not loopback, so credentials never travel in clear text', async () => {
    await expect(connectWebSocket('ws://example.com/live')).rejects.toThrow(/wss/);
  });
});

/** A socket that takes writes and never sends bytes, unless the test pushes some. */
function fakeSocket(): Duplex {
  return new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
}

function accept(socket: Duplex, head: Buffer): WsConnection {
  const request = {
    headers: { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
  } as unknown as IncomingMessage;
  const connection = acceptWebSocket(request, socket, head);
  if (!connection) throw new Error('the upgrade request was refused');
  return connection;
}

/** One client text frame, masked, for a payload shorter than 126 bytes. */
function maskedText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length >= 126) throw new Error('maskedText only builds the short form');
  const key = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(payload.map((byte, i) => byte ^ key[i % 4]));
  return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), key, masked]);
}

/** Lets the setImmediate that starts a connection run. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
