/**
 * Wire protocol between the shared LSP daemon and its clients.
 *
 * Each message is one JSON object terminated by a newline, sent over a Unix
 * domain socket (a named pipe on Windows). A client first sends `attach`, which
 * makes its connection a lease that keeps the daemon alive. `call` runs one LSP
 * tool; `cancel` abandons one in-flight call.
 */
import type { OutputContext } from '../../grouped-file-output.js';
export declare const LSP_DAEMON_PROTOCOL_VERSION = 2;
/** Upper bound on one message, so a broken peer cannot grow the read buffer without limit. */
export declare const LSP_DAEMON_MAX_LINE_LENGTH: number;
export interface LspToolResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}
export type LspDaemonRequest = {
    id: string;
    method: 'attach';
} | {
    id: string;
    method: 'call';
    tool: string;
    args: Record<string, unknown>;
    context: OutputContext;
} | {
    id: string;
    method: 'cancel';
};
export type LspDaemonResponse = {
    id: string;
    result: unknown;
} | {
    id: string;
    error: string;
};
/** Splits a byte stream into complete lines. Multi-byte characters split across chunks are kept intact. */
export declare class LineReader {
    private readonly decoder;
    private buffered;
    push(chunk: Buffer): string[];
}
export declare function encodeMessage(message: LspDaemonRequest | LspDaemonResponse): string;
/** Parses one line into a response, or null when it is not a well-formed response. */
export declare function parseResponse(line: string): LspDaemonResponse | null;
/** Parses one line into a request, or null when it is not a well-formed request. */
export declare function parseRequest(line: string): LspDaemonRequest | null;
