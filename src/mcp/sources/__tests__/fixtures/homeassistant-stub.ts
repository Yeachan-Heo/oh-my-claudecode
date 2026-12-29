/**
 * Stub Home Assistant server for tests: the REST API (bearer auth, states, services) and the WebSocket API
 * (auth handshake, subscribe_events after auth, ping/pong, state_changed events) on one plain HTTP port on 127.0.0.1.
 * It stands in for a real instance; nothing here talks to one.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface StubState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
}

export interface StubStateChange {
  entity_id: string;
  old_state: StubState | null;
  new_state: StubState | null;
}

export interface StubRestCall {
  method: string;
  path: string;
  auth: string | undefined;
  body: unknown;
}

export interface HomeassistantStub {
  /** The base URL with the http scheme, as HASS_URL holds it. */
  httpUrl: string;
  /** Every REST request that reached the stub, in arrival order. */
  readonly rest: StubRestCall[];
  /** Every WebSocket message a client sent, in arrival order. */
  readonly messages: Array<Record<string, unknown>>;
  /** The states that GET /api/states returns. Tests set it. */
  states: StubState[];
  /** WebSocket connections accepted so far. */
  readonly connections: number;
  /** Subscriptions accepted so far, on any connection. A subscription is accepted only after auth, for state_changed. */
  readonly subscribed: number;
  /** Sends a state_changed event to every connection that subscribed. */
  emitStateChanged(data: StubStateChange): void;
  /** Destroys every open WebSocket connection. */
  dropAll(): void;
  close(): Promise<void>;
}

export async function startHomeassistantStub(token: string): Promise<HomeassistantStub> {
  const rest: StubRestCall[] = [];
  const messages: Array<Record<string, unknown>> = [];
  const sockets = new Set<Subscriber>();
  let accepted = 0;
  let subscribed = 0;

  const stub: HomeassistantStub = {
    httpUrl: '',
    rest,
    messages,
    states: [],
    get connections() {
      return accepted;
    },
    get subscribed() {
      return subscribed;
    },
    emitStateChanged(data) {
      for (const subscriber of sockets) {
        if (subscriber.subscribeId !== undefined && subscriber.eventType === 'state_changed') {
          subscriber.send({
            id: subscriber.subscribeId,
            type: 'event',
            event: { event_type: 'state_changed', data, origin: 'LOCAL', time_fired: new Date().toISOString() },
          });
        }
      }
    },
    dropAll() {
      for (const subscriber of sockets) subscriber.socket.destroy();
      sockets.clear();
    },
    async close() {
      stub.dropAll();
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };

  const httpServer = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    request.on('end', () => handleRest(request, response, body));
  });

  const handleRest = (request: IncomingMessage, response: ServerResponse, body: string): void => {
    const path = request.url ?? '';
    const auth = request.headers.authorization;
    rest.push({ method: request.method ?? '', path, auth, body: body === '' ? undefined : JSON.parse(body) });
    if (auth !== `Bearer ${token}`) {
      sendJson(response, 401, { message: '401: Unauthorized' });
      return;
    }
    if (request.method === 'GET' && path === '/api/') return sendJson(response, 200, { message: 'API running.' });
    if (request.method === 'GET' && path === '/api/states') return sendJson(response, 200, stub.states);
    if (request.method === 'GET' && path.startsWith('/api/states/')) {
      const id = decodeURIComponent(path.slice('/api/states/'.length));
      const found = stub.states.find((state) => state.entity_id === id);
      return found ? sendJson(response, 200, found) : sendJson(response, 404, { message: 'Entity not found.' });
    }
    if (request.method === 'GET' && path === '/api/services') {
      return sendJson(response, 200, [{ domain: 'light', services: { turn_on: {}, turn_off: {} } }]);
    }
    if (request.method === 'POST' && path.startsWith('/api/services/')) return sendJson(response, 200, []);
    sendJson(response, 404, { message: 'Not found' });
  };

  httpServer.on('upgrade', (request, socket: Duplex, head: Buffer) => {
    const key = request.headers['sec-websocket-key'];
    if (request.url !== '/api/websocket' || typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    accepted += 1;
    const subscriber = new Subscriber(socket, token, messages, () => {
      subscribed += 1;
    });
    sockets.add(subscriber);
    socket.on('data', (chunk: Buffer) => subscriber.receive(chunk));
    const forget = (): void => {
      sockets.delete(subscriber);
    };
    socket.on('close', forget);
    socket.on('error', forget);
    subscriber.send({ type: 'auth_required', ha_version: '2026.1.0' });
    if (head.length > 0) subscriber.receive(head);
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;
  stub.httpUrl = `http://127.0.0.1:${port}`;
  return stub;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

/** One accepted WebSocket connection: frames in, frames out, and the auth and subscribe steps. */
class Subscriber {
  subscribeId: number | undefined;
  eventType: string | undefined;
  private authenticated = false;
  private buffer = Buffer.alloc(0);

  constructor(
    readonly socket: Duplex,
    private readonly token: string,
    private readonly messages: Array<Record<string, unknown>>,
    private readonly onSubscribed: () => void,
  ) {}

  send(payload: Record<string, unknown>): void {
    this.socket.write(encodeText(JSON.stringify(payload)));
  }

  receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const parsed = takeClientFrames(this.buffer);
    this.buffer = Buffer.from(parsed.rest);
    for (const text of parsed.texts) this.handle(JSON.parse(text) as Record<string, unknown>);
    if (parsed.closed) this.socket.end();
  }

  private handle(message: Record<string, unknown>): void {
    this.messages.push(message);
    switch (message.type) {
      case 'auth':
        if (message.access_token === this.token) {
          this.authenticated = true;
          this.send({ type: 'auth_ok', ha_version: '2026.1.0' });
        } else {
          this.send({ type: 'auth_invalid', message: 'Invalid access token or password' });
          this.socket.end();
        }
        break;
      case 'subscribe_events': {
        // As Home Assistant does: a subscription needs a finished auth, and this stub serves only state_changed.
        const accepted = this.authenticated && message.event_type === 'state_changed';
        if (accepted) {
          this.subscribeId = message.id as number;
          this.eventType = 'state_changed';
          this.onSubscribed();
          this.send({ id: message.id, type: 'result', success: true, result: null });
        } else {
          this.send({
            id: message.id,
            type: 'result',
            success: false,
            error: { code: 'invalid_format', message: 'subscribe_events needs auth and event_type state_changed' },
          });
        }
        break;
      }
      case 'ping':
        this.send({ id: message.id, type: 'pong' });
        break;
      default:
        break;
    }
  }
}

/** One unmasked text frame, the form a server sends. */
function encodeText(text: string): Buffer {
  const body = Buffer.from(text, 'utf8');
  let header: Buffer;
  if (body.length < 126) {
    header = Buffer.from([0x81, body.length]);
  } else if (body.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([header, body]);
}

/** Splits the complete masked frames a client sent off the buffer. */
function takeClientFrames(buffer: Buffer): { texts: string[]; rest: Buffer; closed: boolean } {
  const texts: string[] = [];
  let closed = false;
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let length = buffer[offset + 1] & 0x7f;
    let position = offset + 2;
    if (length === 126) {
      if (buffer.length - position < 2) break;
      length = buffer.readUInt16BE(position);
      position += 2;
    } else if (length === 127) {
      if (buffer.length - position < 8) break;
      length = Number(buffer.readBigUInt64BE(position));
      position += 8;
    }
    let mask: Uint8Array | undefined;
    if (masked) {
      if (buffer.length - position < 4) break;
      mask = buffer.subarray(position, position + 4);
      position += 4;
    }
    if (buffer.length - position < length) break;
    const payload = Buffer.from(buffer.subarray(position, position + length));
    if (mask) for (let i = 0; i < length; i++) payload[i] ^= mask[i % 4];
    offset = position + length;
    if (opcode === 0x1) texts.push(payload.toString('utf8'));
    else if (opcode === 0x8) closed = true;
  }
  return { texts, rest: buffer.subarray(offset), closed };
}
