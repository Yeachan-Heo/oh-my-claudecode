import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { ChannelToolDefinition } from './channel-sources.js';
import { type ShutdownProcessLike } from './standalone-shutdown.js';
export declare const CHANNEL_CONTENT_MAX_BYTES = 2000;
/**
 * MCP server that pushes channel events into a Claude Code session. `extraInstructions`
 * adds lines that describe the sources this process runs.
 */
export declare function createChannelServer(extraInstructions?: readonly string[]): Server;
/** Adds a tool that the connected session can call. The name must be unique on the server. */
export declare function registerChannelTool(server: Server, tool: ChannelToolDefinition): void;
/**
 * Sends an event as channel notifications. The content is framed as untrusted data from `source`, and the whole
 * frame of each notification fits CHANNEL_CONTENT_MAX_BYTES. Content over that limit is split into parts on
 * character and line boundaries; the meta of each part carries `part` and `parts`. Meta keys that do not match the
 * key rule are dropped with a warning.
 */
export declare function sendChannelEvent(server: Server, event: {
    source: string;
    content: string;
    meta: Record<string, unknown>;
}): Promise<void>;
/**
 * Delivers the inbox on every poll until `signal` aborts. Resolves once the poll in flight, if any, has ended,
 * so a send in progress ends in done/ before the caller stops. Errors are logged; the next poll tries again.
 */
export declare function pollChannelInbox(server: Server, inboxDir: string, signal: AbortSignal, pollIntervalMs?: number): Promise<void>;
/**
 * Sends each inbox entry as a channel notification, oldest first, then moves
 * the file to `done/`. A file that does not parse is moved without a
 * notification. A read that fails for a moment leaves its file in the inbox and
 * the poll goes on. A failed send leaves the file in the inbox and stops.
 * Returns the number of notifications sent.
 */
export declare function deliverChannelInbox(server: Server, inboxDir: string): Promise<number>;
export interface RunChannelServerOptions {
    server: Server;
    transport: Parameters<Server['connect']>[0];
    /** Runs when the client sends notifications/initialized: the handshake is done and events can be sent. */
    onInitialized?: () => void;
    /** Runs when shutdown starts. A promise it returns is waited for, like a send in flight, up to the shutdown bound. */
    onShutdown?: () => Promise<void> | void;
    /** The process whose signals and stdin end the server; the current process when omitted. */
    processRef?: ShutdownProcessLike;
}
/**
 * Connects the server and runs until a shutdown starts: SIGTERM, SIGINT, stdin ending (Claude Code closing the pipe) or the
 * parent process going away. Resolves with the reason; the caller exits, since a registered SIGTERM listener no longer ends
 * the process by itself.
 */
export declare function runChannelServer(options: RunChannelServerOptions): Promise<string>;
/** Cuts text to at most maxBytes of UTF-8 without splitting a character. */
export declare function truncateUtf8(text: string, maxBytes: number): string;
