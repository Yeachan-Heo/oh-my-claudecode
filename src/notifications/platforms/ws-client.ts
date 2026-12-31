/**
 * Minimal WebSocket client (RFC 6455) over node:net or node:tls, for the platforms that keep a socket open. It sends
 * text frames, answers pings, reassembles fragmented messages and refuses oversized ones. It adds no dependency: the
 * step names none for it.
 */

import { createHash, randomBytes } from "node:crypto";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, TLSSocket } from "node:tls";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 1024 * 1024;
/** After a close frame, a peer that does not close its side is dropped after this long. */
const CLOSE_GRACE_MS = 1000;

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

export interface WsOptions {
  /** ws:// or wss:// URL. */
  url: string;
  headers?: Record<string, string>;
  /** Replaces the socket factory (tests reach a local server through it). Defaults to node:tls for wss and node:net for ws. */
  connect?: (host: string, port: number, secure: boolean) => Socket;
  /** Aborting closes the connection. */
  signal?: AbortSignal;
  /** Called once the handshake succeeds, before the first message is read, so a reply can be sent from here. */
  onOpen?: (client: WsClient) => void;
  /** Called with each complete text or binary message, decoded as UTF-8. */
  onMessage?: (text: string) => void;
  /** Called once after the connection closes, whether or not the handshake completed. */
  onClose?: () => void;
  /**
   * The clock starts when the socket is created, so a peer that does not complete the handshake within this long is
   * dropped (no ping is sent before the handshake). After the handshake, this long with no data from the peer sends a ping;
   * if the next such period also passes silently, the socket is destroyed. Unset: the connection is never probed.
   */
  idleTimeoutMs?: number;
}

export interface WsClient {
  send(text: string): void;
  close(): void;
}

/** Client frames are always masked, as the protocol requires. */
export function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | length]);
  } else if (length < 0x10000) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  const masked = Buffer.alloc(length);
  for (let i = 0; i < length; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

/** Splits the bytes at the start of a server stream into frames. Returns null while a frame is incomplete. */
export function decodeServerFrame(
  buffer: Buffer,
): { fin: boolean; opcode: number; payload: Buffer; consumed: number } | null | "too-large" {
  if (buffer.length < 2) return null;
  const fin = (buffer[0] & 0x80) !== 0;
  const opcode = buffer[0] & 0x0f;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const big = buffer.readBigUInt64BE(2);
    if (big > BigInt(MAX_MESSAGE_BYTES)) return "too-large";
    length = Number(big);
    offset = 10;
  }
  if (length > MAX_MESSAGE_BYTES) return "too-large";
  if (buffer.length < offset + length) return null;
  return { fin, opcode, payload: Buffer.from(buffer.subarray(offset, offset + length)), consumed: offset + length };
}

export function openWebSocket(options: WsOptions): Promise<WsClient> {
  const url = new URL(options.url);
  const secure = url.protocol === "wss:";
  if (!secure && url.protocol !== "ws:") return Promise.reject(new Error("WebSocket URL must use ws or wss"));
  const port = Number(url.port) || (secure ? 443 : 80);
  const key = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1").update(key + GUID).digest("base64");
  const socket = options.connect
    ? options.connect(url.hostname, port, secure)
    : secure
      ? connectTls({ host: url.hostname, port, servername: url.hostname })
      : connectTcp({ host: url.hostname, port });

  return new Promise<WsClient>((resolve, reject) => {
    let upgraded = false;
    let buffer = Buffer.alloc(0);
    let fragments: Buffer[] = [];
    let fragmentBytes = 0;

    let closing = false;
    const client: WsClient = {
      send(text) {
        if (upgraded && !closing && !socket.destroyed) socket.write(encodeClientFrame(OP_TEXT, Buffer.from(text, "utf-8")));
      },
      close() {
        if (closing || socket.destroyed) return;
        closing = true;
        if (!upgraded) {
          socket.destroy();
          return;
        }
        socket.end(encodeClientFrame(OP_CLOSE, Buffer.alloc(0)));
        const timer = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS);
        timer.unref();
        socket.once("close", () => clearTimeout(timer));
      },
    };

    // Idle probe: the clock runs from the socket's creation, so a silent handshake is dropped too. After the handshake, any
    // data from the peer, a pong included, restarts the clock.
    const idleTimeoutMs = options.idleTimeoutMs;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let pingPending = false;
    const armIdle = (timeoutMs: number): void => {
      idleTimer = setTimeout(() => {
        if (!upgraded || pingPending) {
          socket.destroy();
          return;
        }
        pingPending = true;
        if (!closing && !socket.destroyed) socket.write(encodeClientFrame(OP_PING, Buffer.alloc(0)));
        armIdle(timeoutMs);
      }, timeoutMs);
    };
    const noteActivity = (): void => {
      if (idleTimeoutMs === undefined) return;
      pingPending = false;
      clearTimeout(idleTimer);
      armIdle(idleTimeoutMs);
    };
    if (idleTimeoutMs !== undefined) armIdle(idleTimeoutMs);

    const handleFrame = (fin: boolean, opcode: number, payload: Buffer): void => {
      if (opcode === OP_TEXT || opcode === OP_BINARY) {
        fragments = [payload];
        fragmentBytes = payload.length;
      } else if (opcode === OP_CONTINUATION) {
        fragments.push(payload);
        fragmentBytes += payload.length;
        if (fragmentBytes > MAX_MESSAGE_BYTES) {
          socket.destroy();
          return;
        }
      } else if (opcode === OP_PING) {
        if (!socket.destroyed) socket.write(encodeClientFrame(OP_PONG, payload));
        return;
      } else if (opcode === OP_CLOSE) {
        client.close();
        return;
      } else {
        return;
      }
      if (fin) {
        const text = Buffer.concat(fragments).toString("utf-8");
        fragments = [];
        fragmentBytes = 0;
        options.onMessage?.(text);
      }
    };

    const readFrames = (): void => {
      for (;;) {
        const frame = decodeServerFrame(buffer);
        if (frame === null) return;
        if (frame === "too-large") {
          socket.destroy();
          return;
        }
        buffer = buffer.subarray(frame.consumed);
        handleFrame(frame.fin, frame.opcode, frame.payload);
      }
    };

    const onHandshake = (): void => {
      const headers: Record<string, string> = {
        Host: url.host,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
        ...options.headers,
      };
      const head = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("");
      socket.write(`GET ${url.pathname || "/"}${url.search} HTTP/1.1\r\n${head}\r\n`);
    };

    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buffer.subarray(0, end).toString("latin1");
        buffer = buffer.subarray(end + 4);
        const status = /^HTTP\/1\.1 (\d{3})/.exec(head)?.[1];
        const accept = /^sec-websocket-accept:\s*(.+)$/im.exec(head)?.[1]?.trim();
        if (status !== "101" || accept !== expectedAccept) {
          socket.destroy();
          reject(new Error(`WebSocket handshake refused: HTTP ${status ?? "none"}`));
          return;
        }
        upgraded = true;
        options.onOpen?.(client);
        resolve(client);
      }
      noteActivity();
      readFrames();
    };

    socket.on("data", onData);
    socket.on("error", (error) => {
      if (!upgraded) reject(error);
    });
    const onAbort = (): void => client.close();
    socket.on("close", () => {
      clearTimeout(idleTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (!upgraded) reject(new Error("connection closed before the WebSocket handshake"));
      options.onClose?.();
    });
    options.signal?.addEventListener("abort", onAbort, { once: true });
    socket.once(socket instanceof TLSSocket ? "secureConnect" : "connect", onHandshake);
  });
}
