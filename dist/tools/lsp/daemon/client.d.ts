/**
 * Client side of the shared LSP daemon: one attached connection and its calls.
 */
import { type LspToolResult } from './protocol.js';
/** Client-side limit for one tool call; the call is cancelled on the daemon when it expires. */
export declare const LSP_DAEMON_CALL_TIMEOUT_MS = 120000;
/** How long an attach may take before the daemon counts as unavailable. */
export declare const ATTACH_TIMEOUT_MS = 5000;
/**
 * The daemon cannot be used: it is not running, its socket refuses connections, or the connection broke.
 * Callers fall back to the local LSP tools on this error only.
 */
export declare class LspDaemonUnavailableError extends Error {
    constructor(message: string);
}
export interface LspDaemonCallOptions {
    /** Directory that relative `file` and `directory` arguments are resolved against. */
    cwd: string;
    signal?: AbortSignal;
    timeoutMs?: number;
}
export declare class LspDaemonConnection {
    readonly pid: number;
    private readonly socket;
    private readonly reader;
    private readonly pending;
    private closed;
    private constructor();
    get isClosed(): boolean;
    /** Connects to the daemon and attaches; the attached connection keeps the daemon alive until closed. */
    static attach(socketPath: string): Promise<LspDaemonConnection>;
    /** Runs one LSP tool on the daemon. Rejects on a tool error, on cancel, on timeout, or when the connection is lost. */
    call(tool: string, args: Record<string, unknown>, options: LspDaemonCallOptions): Promise<LspToolResult>;
    close(): void;
    private onData;
    private handleLines;
    private send;
    private writeLine;
    private failAll;
}
