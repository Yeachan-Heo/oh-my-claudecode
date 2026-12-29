/**
 * The Fish Audio socket: one MessagePack map per binary frame, carried by the small WebSocket client in ws.ts. The API key
 * goes in the headers only; it is never part of a URL or an error text.
 */
import { decode, encode } from '@msgpack/msgpack';
import { connectWebSocket } from './ws.js';
const FISH_BASE_URL = 'wss://api.fish.audio';
/** RFC 6455 close code for data that does not fit the message type. */
const CLOSE_INVALID_PAYLOAD = 1007;
/** Returns a function that opens Fish sockets with this key. `baseUrl` is only changed by tests. */
export function openFishSocket(apiKey, baseUrl = FISH_BASE_URL) {
    return async (path, model) => {
        const connection = await connectWebSocket(baseUrl + path, { Authorization: `Bearer ${apiKey}`, model });
        return new FishConnection(connection);
    };
}
class FishConnection {
    connection;
    constructor(connection) {
        this.connection = connection;
    }
    send(message) {
        this.connection.sendBinary(encode(message));
    }
    onMessage(listener) {
        this.connection.on('binary', (bytes) => {
            const message = decodeMap(bytes);
            if (message === undefined) {
                this.connection.close(CLOSE_INVALID_PAYLOAD);
                return;
            }
            listener(message);
        });
    }
    onClose(listener) {
        // A connection that has already closed emits no more close events, so the listener is called on the next turn.
        if (this.connection.isOpen)
            this.connection.on('close', listener);
        else
            queueMicrotask(listener);
    }
    close() {
        this.connection.close();
    }
}
/** Decodes one frame. Returns undefined when it is not a MessagePack map. */
function decodeMap(bytes) {
    let value;
    try {
        value = decode(bytes);
    }
    catch {
        return undefined;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value) || value instanceof Uint8Array)
        return undefined;
    return value;
}
