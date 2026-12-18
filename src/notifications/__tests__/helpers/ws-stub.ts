/**
 * Test double for a WebSocket server: a node:http server that completes the RFC 6455 opening handshake and exchanges
 * single-frame text messages. It has no dependencies and is used only by tests; production code never imports it.
 */

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

export interface WsStubConnection {
  /** Zero-based order of the connection on this stub. */
  readonly index: number;
  /** Text messages received from the client, in order. */
  readonly received: string[];
  /** Send one text message to the client. */
  send(text: string): void;
  /** Send a close frame and end the connection. */
  close(): void;
  /** Drop the TCP connection without a close frame, as a network failure does. */
  destroy(): void;
}

export interface WsStubOptions {
  /** Plain HTTP requests (everything except the WebSocket upgrade). */
  onRequest?(request: IncomingMessage, response: ServerResponse): void;
  /** Called once per accepted WebSocket connection, after the handshake. */
  onConnection?(connection: WsStubConnection): void;
  /** Called for each text message the client sends, after it is recorded. */
  onMessage?(connection: WsStubConnection, text: string): void;
}

export interface WsStub {
  /** Base URL, for example http://127.0.0.1:41234. WebSocket clients use ws:// on the same address. */
  readonly url: string;
  /** Connections accepted so far, in order. */
  readonly connections: WsStubConnection[];
  /** Close every connection and stop listening. */
  close(): Promise<void>;
}

function acceptKey(key: string): string {
  return createHash("sha1").update(key + WEBSOCKET_GUID).digest("base64");
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 0x10000) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Parse one complete client frame from the buffer. Returns the frame and the number of bytes it used, or null when
 * the buffer does not yet hold a whole frame. Client frames are masked, as RFC 6455 requires.
 */
function decodeFrame(buffer: Buffer): { opcode: number; payload: Buffer; used: number } | null {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  const maskBytes = masked ? 4 : 0;
  if (buffer.length < offset + maskBytes + length) return null;
  const mask = masked ? buffer.subarray(offset, offset + 4) : null;
  const raw = buffer.subarray(offset + maskBytes, offset + maskBytes + length);
  const payload = Buffer.alloc(length);
  for (let i = 0; i < length; i++) payload[i] = mask ? raw[i] ^ mask[i % 4] : raw[i];
  return { opcode, payload, used: offset + maskBytes + length };
}

class StubConnection implements WsStubConnection {
  readonly received: string[] = [];
  private buffer: Buffer;
  private closed = false;

  constructor(
    readonly index: number,
    private readonly socket: Socket,
    head: Buffer,
    private readonly onText: (text: string) => void,
  ) {
    this.buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", () => this.end());
    socket.on("close", () => {
      this.closed = true;
    });
    // Bytes that arrived with the upgrade request belong to the first frames.
    if (head.length > 0) this.onData(head);
  }

  send(text: string): void {
    if (this.closed) return;
    this.socket.write(encodeFrame(OPCODE_TEXT, Buffer.from(text, "utf-8")));
  }

  close(): void {
    if (this.closed) return;
    this.socket.write(encodeFrame(OPCODE_CLOSE, Buffer.alloc(0)));
    this.end();
  }

  destroy(): void {
    this.socket.destroy();
  }

  private end(): void {
    this.closed = true;
    this.socket.end();
  }

  onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = decodeFrame(this.buffer);
      if (!frame) return;
      this.buffer = this.buffer.subarray(frame.used);
      if (frame.opcode === OPCODE_TEXT) {
        const text = frame.payload.toString("utf-8");
        this.received.push(text);
        this.onText(text);
      } else if (frame.opcode === OPCODE_PING) {
        this.socket.write(encodeFrame(OPCODE_PONG, frame.payload));
      } else if (frame.opcode === OPCODE_CLOSE) {
        this.close();
        return;
      }
    }
  }
}

/** Start a stub on 127.0.0.1 with an ephemeral port. */
export function startWsStub(options: WsStubOptions = {}): Promise<WsStub> {
  const connections: WsStubConnection[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((request, response) => {
    if (options.onRequest) {
      options.onRequest(request, response);
      return;
    }
    response.statusCode = 404;
    response.end();
  });

  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    const key = request.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
    );
    const connection: StubConnection = new StubConnection(connections.length, socket, head, (text) =>
      options.onMessage?.(connection, text),
    );
    connections.push(connection);
    options.onConnection?.(connection);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        connections,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}
