/**
 * HTTP tool invoke endpoint. invokeTool decides whether a registry tool may run for a request and runs it; the local
 * server (startToolsHttpServer) and `omc tools call` both go through it, so they answer alike.
 *
 * Policy: a tool runs when it is read-only (annotations.readOnlyHint, outside the opt-in and desktop groups), when it is named in
 * the fixed read-only list, or when OMC_TOOLS_HTTP_ALLOW names it. The external memory read tools need the allow entry.
 * python_repl, external_memory_forget and the secrets group never run here, and tools that send data out do not run in an off-record session.
 * A tool whose group is off in OMC_DISABLE_TOOLS answers 404, the same as a tool that is not registered.
 */
import { type Server } from 'node:http';
import { type ToolDef } from '../mcp/tool-registry.js';
/** Read-only tools reachable by default; their handlers set no readOnlyHint. */
export declare const READ_ONLY_TOOL_NAMES: readonly string[];
export type ToolResult = Awaited<ReturnType<ToolDef['handler']>>;
export interface InvokeRequest {
    tool: string;
    args: Record<string, unknown>;
    idempotencyKey?: string;
}
export interface InvokePolicy {
    /** The registry the endpoint serves, built with the same environment as the server. */
    tools: readonly ToolDef[];
    /** OMC_DISABLE_TOOLS value: disabled groups answer 404. */
    disableEnv?: string;
    /** Names from OMC_TOOLS_HTTP_ALLOW. */
    allow: ReadonlySet<string>;
    /** Stored results for repeated idempotency keys; without it a key does not replay. */
    replays?: ReplayCache;
}
export type InvokeOutcome = {
    status: 200;
    body: {
        ok: true;
        result: ToolResult;
    };
} | {
    status: 400 | 403 | 404 | 500;
    body: {
        ok: false;
        error: string;
    };
};
/** The token in OMC_TOOLS_HTTP_TOKEN must be at least this long, or the server does not start. */
export declare const TOOLS_HTTP_MIN_TOKEN_LENGTH = 24;
/** Larger request bodies answer 413. */
export declare const TOOLS_HTTP_MAX_BODY_BYTES: number;
/** A stored result replays for an idempotent tool for this long. */
export declare const IDEMPOTENCY_TTL_MS: number;
export interface ReplayCache {
    get(key: string): ToolResult | undefined;
    set(key: string, result: ToolResult): void;
}
/**
 * Results by key, kept for IDEMPOTENCY_TTL_MS and at most REPLAY_CACHE_MAX_ENTRIES. Expired entries are dropped when a new one is
 * stored, and the oldest go first when the cache is full.
 */
export declare function createReplayCache(now?: () => number): ReplayCache;
/** The names listed in OMC_TOOLS_HTTP_ALLOW, trimmed; empty entries are ignored. */
export declare function parseAllowList(value: string | undefined): Set<string>;
export declare function policyFromEnv(env: NodeJS.ProcessEnv, tools: readonly ToolDef[]): InvokePolicy;
/** The bearer token the server accepts: OMC_TOOLS_HTTP_TOKEN. */
export declare function tokenFromEnv(env: NodeJS.ProcessEnv): string | undefined;
/** Runs the tool named in `body` if the policy allows it. `body` is the parsed JSON request, not yet validated. */
export declare function invokeTool(body: unknown, policy: InvokePolicy): Promise<InvokeOutcome>;
export interface ToolsHttpOptions {
    port: number;
    /** OMC_TOOLS_HTTP_TOKEN; the server refuses to start unless it has at least TOOLS_HTTP_MIN_TOKEN_LENGTH characters. */
    token: string | undefined;
    policy: InvokePolicy;
}
/**
 * Starts POST /tools/invoke on 127.0.0.1. Requests with an Origin header, or with a Host header that is not loopback,
 * are refused with 403, so a page open in a browser cannot reach the endpoint.
 */
export declare function startToolsHttpServer(options: ToolsHttpOptions): Promise<Server>;
