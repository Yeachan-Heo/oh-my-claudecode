import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

/** Test stand-in for a WebSocket server: a real RFC 6455 handshake, with frames checked as a client must send them. */

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface FakeWsConnection {
  headers: IncomingMessage["headers"];
  /** Text messages the client sent, in order. */
  received: string[];
  send(text: string): void;
}

export interface FakeWsServerOptions {
  onConnect?: (connection: FakeWsConnection) => void;
  onFrame?: (connection: FakeWsConnection, text: string) => void;
}

export interface FakeWsServer {
  url: string;
  port: number;
  connections: FakeWsConnection[];
  close(): Promise<void>;
}

/** A server frame is not masked. */
export function serverFrame(text: string): Buffer {
  const body = Buffer.from(text, "utf-8");
  let header: Buffer;
  if (body.length < 126) {
    header = Buffer.from([0x81, body.length]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  }
  return Buffer.concat([header, body]);
}

/** Reads one client frame. Clients must mask; an unmasked frame is reported as a protocol error. */
export function readClientFrame(buffer: Buffer): { opcode: number; text: string; consumed: number } | "unmasked" | null {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  }
  if ((buffer[1] & 0x80) === 0) return "unmasked";
  if (buffer.length < offset + 4 + length) return null;
  const mask = buffer.subarray(offset, offset + 4);
  const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
  for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
  return { opcode, text: payload.toString("utf-8"), consumed: offset + 4 + length };
}

export async function startFakeWsServer(options: FakeWsServerOptions = {}): Promise<FakeWsServer> {
  const connections: FakeWsConnection[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer((_request, response) => {
    response.writeHead(404).end();
  });
  server.on("upgrade", (request, socket: Duplex) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const key = String(request.headers["sec-websocket-key"]);
    const accept = createHash("sha1").update(key + GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const received: string[] = [];
    const connection: FakeWsConnection = {
      headers: request.headers,
      received,
      send: (text) => {
        socket.write(serverFrame(text));
      },
    };
    connections.push(connection);
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        const frame = readClientFrame(buffered);
        if (frame === null) break;
        if (frame === "unmasked") {
          socket.destroy();
          return;
        }
        buffered = buffered.subarray(frame.consumed);
        if (frame.opcode === 1) {
          received.push(frame.text);
          options.onFrame?.(connection, frame.text);
        }
      }
    });
    options.onConnect?.(connection);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/`,
    port,
    connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

export async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
