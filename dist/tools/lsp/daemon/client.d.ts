/**
 * Client side of the shared LSP daemon: one attached connection and its calls.
 */
import type { OutputContext } from '../../grouped-file-output.js';
import { type LspToolResult } from './protocol.js';
/** Client-side limit for one tool call; the call is cancelled on the daemon when it expires. */
export declare const LSP_DAEMON_CALL_TIMEOUT_MS = 120000;
/** How long an attach may take before the daemon counts as unavailable. */
export declare const ATTACH_TIMEOUT_MS = 5000;
/** Whether LSP tools are routed through the shared daemon (OMC_LSP_DAEMON=1). */
export declare function isLspDaemonEnabled(): boolean;
/**
 * The daemon cannot be used: it is not running, its socket refuses connections, or the connection broke.
 * Callers may fall back to the local LSP tools only when `dispatched` is false; when it is true the call was already sent
 * to the daemon and may have completed, so retrying it locally could apply a write twice.
 */
export declare class LspDaemonUnavailableError extends Error {
    /** Whether the call had already been sent to the daemon when the connection failed. */
    readonly dispatched: boolean;
    constructor(message: string, dispatched?: boolean);
}
export interface LspDaemonCallOptions {
    /** The caller's output settings: the daemon formats the result with them, and relative path arguments resolve against cwd. */
    context: OutputContext;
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
    private updateSocketRef;
    private failAll;
}
