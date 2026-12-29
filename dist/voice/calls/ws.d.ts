import { EventEmitter } from 'node:events';
import { type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
export declare function websocketAccept(key: string): string;
/**
 * One open connection. Emits `message` with the text of each complete message, and `close` once when it ends. A binary
 * message goes to `binary` as bytes when a `binary` listener is attached; otherwise it is emitted as `message` text.
 */
export declare class WsConnection extends EventEmitter {
    private readonly socket;
    private readonly masking;
    private buffer;
    private fragments;
    private fragmentBytes;
    private fragmentOpcode;
    private closed;
    private closeAnnounced;
    private halted;
    private started;
    /** `masking` is true on the client side, where every frame sent is masked. */
    constructor(socket: Duplex, masking: boolean);
    get isOpen(): boolean;
    /** Bytes that arrived with the handshake, or any bytes handed over by the caller. They are parsed once `start` has run. */
    push(chunk: Buffer): void;
    /**
     * Starts delivering messages. Until then nothing is emitted, so a caller that attaches its listeners in the same turn sees
     * every message in order, including the ones that came with the handshake. A close that happened before start is announced
     * after those messages.
     */
    start(): void;
    send(text: string): void;
    sendBinary(bytes: Uint8Array): void;
    /** Sends a close frame and ends the socket. */
    close(code?: number): void;
    private parse;
    private frame;
    private write;
    private fail;
    private finish;
    /** Emits close once, after the socket ended and start() ran. Before start() it waits, so the caller hears it. */
    private announceClose;
}
/**
 * Answers an upgrade request with the handshake and returns the connection, or refuses the request with 400 and returns
 * undefined. `head` holds any bytes that came in right after the request.
 */
export declare function acceptWebSocket(request: IncomingMessage, socket: Duplex, head: Buffer): WsConnection | undefined;
/**
 * Opens a client connection. Only https and wss are used, except for loopback addresses, which the tests use. Headers
 * may carry credentials; they are sent and never logged.
 */
export declare function connectWebSocket(url: string, headers?: Readonly<Record<string, string>>, timeoutMs?: number): Promise<WsConnection>;
