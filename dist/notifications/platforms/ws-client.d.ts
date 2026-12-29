/**
 * Minimal WebSocket client (RFC 6455) over node:net or node:tls, for the platforms that keep a socket open. It sends
 * text frames, answers pings, reassembles fragmented messages and refuses oversized ones. It adds no dependency: the
 * step names none for it.
 */
import { type Socket } from "node:net";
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
}
export interface WsClient {
    send(text: string): void;
    close(): void;
}
/** Client frames are always masked, as the protocol requires. */
export declare function encodeClientFrame(opcode: number, payload: Buffer): Buffer;
/** Splits the bytes at the start of a server stream into frames. Returns null while a frame is incomplete. */
export declare function decodeServerFrame(buffer: Buffer): {
    fin: boolean;
    opcode: number;
    payload: Buffer;
    consumed: number;
} | null | "too-large";
export declare function openWebSocket(options: WsOptions): Promise<WsClient>;
