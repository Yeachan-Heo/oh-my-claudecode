/**
 * The standalone MCP server on the SDK 2.x (`@modelcontextprotocol/server`), behind OMC_MCP_SDK=2.
 *
 * The SDK negotiates the protocol revision: a 2025-era client (initialize, 2025-03-26 to 2025-11-25) and a 2026-07-28
 * client (per-request envelope) are served by the same handlers. Tool, resource and instruction answers come from the
 * shared standalone handlers, so the two paths return the same names, order, schemas and instruction bytes. The Tasks
 * extension lets a python `execute` answer at once with a task that the client polls with `tasks/get` and stops with
 * `tasks/cancel`.
 */
import { McpServer } from '@modelcontextprotocol/server';
import { type ServeStdioOptions } from '@modelcontextprotocol/server/stdio';
import type { StandaloneToolResult } from '../standalone-handlers.js';
/** The task policy: which calls run as tasks. The work of a cancelled task receives an aborted signal. */
export interface Sdk2TaskPolicy {
    /** Directory of the task files. */
    stateDir: string;
    /** The task context of a call that runs as a task, or undefined for a plain call. */
    taskContext(name: string, args: unknown): Record<string, unknown> | undefined;
}
export interface Sdk2SessionResources {
    list(): Promise<unknown[]>;
    read(uri: string): Promise<string>;
}
export interface Sdk2ServerOptions {
    name: string;
    version: string;
    instructions?: string;
    toolListChanged: boolean;
    listTools(): {
        tools: unknown[];
    };
    callTool(name: string, args: unknown, signal?: AbortSignal): Promise<StandaloneToolResult>;
    sessionResources?: Sdk2SessionResources;
    tasks?: Sdk2TaskPolicy;
    /** Called once the client has sent notifications/initialized, with the capabilities it declared at initialize. */
    onInitialized?: (clientCapabilities: unknown) => void;
}
export declare function createSdk2Server(options: Sdk2ServerOptions): McpServer;
export interface Sdk2Connection {
    /** Sends the host the new tool list. Does nothing before a client connects. */
    notifyToolListChanged(): void;
    close(): Promise<void>;
}
/** Serves the SDK 2.x standalone server over stdio (or the given transport). */
export declare function serveSdk2(options: Sdk2ServerOptions, serveOptions?: ServeStdioOptions): Sdk2Connection;
