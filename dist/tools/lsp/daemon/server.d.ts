/**
 * Server side of the shared LSP daemon. It owns one listening socket, counts attached
 * connections as leases, and stops after LSP_DAEMON_IDLE_MS with no lease.
 */
import { type LspToolResult } from './protocol.js';
/** A daemon with no attached connection stops after this long. */
export declare const LSP_DAEMON_IDLE_MS: number;
/** Delay before an automatic stop whose teardown failed is retried. */
export declare const LSP_DAEMON_STOP_RETRY_MS = 1000;
export interface LspDaemonTool {
    name: string;
    handler: (args: Record<string, unknown>) => Promise<LspToolResult>;
}
export interface LspDaemonServerOptions {
    socketPath: string;
    pidPath: string;
    tools: LspDaemonTool[];
    /** Runs once when the daemon stops, after it has stopped listening and removed its socket and pid files. */
    onExit?: () => void | Promise<void>;
}
export interface LspDaemonServer {
    /** Number of attached connections that keep the daemon alive. */
    leaseCount(): number;
    /** Stops listening, drops every connection, removes the socket and pid files, then runs onExit once. A stop that could not
     * clean up, such as a directory-lock timeout, leaves close() retryable instead of caching the failure. */
    close(): Promise<void>;
}
export declare function startLspDaemonServer(options: LspDaemonServerOptions): Promise<LspDaemonServer>;
