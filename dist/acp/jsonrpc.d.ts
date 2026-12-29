/**
 * JSON-RPC 2.0 peer over newline-delimited JSON on a byte stream (the ACP stdio transport).
 *
 * Each side numbers its own requests: this peer only assigns ids to the requests it sends, and
 * the ids of requests received from the agent are echoed back as they arrive. An incoming
 * message larger than the configured limit fails the peer with ACP_MESSAGE_TOO_LARGE.
 */
import type { Readable, Writable } from 'node:stream';
export declare const ACP_MESSAGE_TOO_LARGE = "ACP_MESSAGE_TOO_LARGE";
export declare class AcpError extends Error {
    readonly code: string;
    /** The agent's JSON-RPC error code, for ACP_RPC_ERROR. */
    readonly rpcCode?: number | undefined;
    constructor(code: string, message: string, 
    /** The agent's JSON-RPC error code, for ACP_RPC_ERROR. */
    rpcCode?: number | undefined);
}
/** A handler failure that answers the request with this JSON-RPC error code (for example -32601). */
export declare class JsonRpcError extends Error {
    readonly code: number;
    constructor(code: number, message: string);
}
/**
 * Limit for one incoming message, from OMC_ACP_MAX_MESSAGE_BYTES (default 64 MiB). 0 disables the limit.
 */
export declare function maxMessageBytes(env?: NodeJS.ProcessEnv): number;
export interface JsonRpcHandlers {
    /** Answers a request from the agent; the returned value is the result, a thrown error becomes a JSON-RPC error. */
    onRequest(method: string, params: unknown, id: number | string): Promise<unknown>;
    onNotification(method: string, params: unknown): void;
    /** Optional: runs after fail() rejected the pending requests, when the stream becomes unusable. */
    onFatal?(error: AcpError): void;
}
export declare class JsonRpcPeer {
    private readonly output;
    private readonly handlers;
    private readonly limit;
    private nextId;
    private readonly pending;
    private chunks;
    private chunkBytes;
    private failed;
    constructor(input: Readable, output: Writable, handlers: JsonRpcHandlers, limit: number);
    request(method: string, params: unknown): Promise<unknown>;
    notify(method: string, params: unknown): void;
    respond(id: number | string, result: unknown): void;
    respondError(id: number | string, code: number, message: string): void;
    /** Rejects every pending request and ignores further input (message too large, a failed handler, or the stream ended). Safe to call more than once. */
    fail(error: AcpError): void;
    private write;
    private onData;
    private handleLine;
}
