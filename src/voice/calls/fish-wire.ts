/**
 * The Fish Audio socket: one MessagePack map per binary frame, carried by the small WebSocket client in ws.ts. The API key
 * goes in the headers only; it is never part of a URL or an error text.
 */
import { decode, encode } from '@msgpack/msgpack';
import type { FishSocket, OpenFishSocket } from './stream-ports.js';
import { connectWebSocket, type WsConnection } from './ws.js';

const FISH_BASE_URL = 'wss://api.fish.audio';
/** RFC 6455 close code for data that does not fit the message type. */
const CLOSE_INVALID_PAYLOAD = 1007;

/** Returns a function that opens Fish sockets with this key. `baseUrl` is only changed by tests. */
export function openFishSocket(apiKey: string, baseUrl = FISH_BASE_URL): OpenFishSocket {
  return async (path, model) => {
    const connection = await connectWebSocket(baseUrl + path, { Authorization: `Bearer ${apiKey}`, model });
    return new FishConnection(connection);
  };
}

class FishConnection implements FishSocket {
  constructor(private readonly connection: WsConnection) {}

  send(message: Record<string, unknown>): void {
    this.connection.sendBinary(encode(message));
  }

  onMessage(listener: (message: Record<string, unknown>) => void): void {
    this.connection.on('binary', (bytes: Buffer) => {
      const message = decodeMap(bytes);
      if (message === undefined) {
        this.connection.close(CLOSE_INVALID_PAYLOAD);
        return;
      }
      listener(message);
    });
  }

  onClose(listener: () => void): void {
    // A connection that has already closed emits no more close events, so the listener is called on the next turn.
    if (this.connection.isOpen) this.connection.on('close', listener);
    else queueMicrotask(listener);
  }

  close(): void {
    this.connection.close();
  }
}

/** Decodes one frame. Returns undefined when it is not a MessagePack map. */
function decodeMap(bytes: Uint8Array): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = decode(bytes);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || value instanceof Uint8Array) return undefined;
  return value as Record<string, unknown>;
}
