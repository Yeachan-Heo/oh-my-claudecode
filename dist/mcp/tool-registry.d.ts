/**
 * Tool Registry for the Standalone MCP Server
 *
 * Single source of truth for the tool surface exposed by standalone-server.ts.
 * Extracted here so tests can import the same aggregation path without triggering
 * server-side effects (Server construction, transport startup, process.exit hooks).
 *
 * AST tools (ast_grep_search, ast_grep_replace) gracefully degrade at *runtime*
 * when @ast-grep/napi is unavailable — they are always present in the registry
 * but return a helpful error message instead of results.
 *
 * Team runtime tools (omc_run_team_start, omc_run_team_status) are intentionally
 * excluded: they live in the separate "team" MCP server (bridge/team-mcp.cjs).
 */
import { type ToolCategory } from '../constants/index.js';
import { type OptInEnv } from '../tools/opt-in-tools.js';
import { z } from 'zod';
import type { ToolMeta } from '../tools/types.js';
/** Minimal tool definition shape shared across all tool families. */
export interface ToolDef {
    name: string;
    description: string;
    /**
     * The description that changes while the server runs. ListTools calls it on each request and falls back to
     * `description`. The field stays a plain string so the tool can be copied by spread (tagCategory).
     */
    describe?: () => string;
    category?: ToolCategory;
    annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
    };
    _meta?: ToolMeta;
    schema: z.ZodRawShape | z.ZodObject<z.ZodRawShape>;
    /** A raw JSON Schema for a tool proxied from another server. ListTools sends it instead of schema. */
    inputSchema?: Record<string, unknown>;
    handler: (args: unknown, options?: {
        signal?: AbortSignal;
    }) => Promise<{
        content: Array<{
            type: 'text';
            text: string;
        }>;
        isError?: boolean;
    }>;
}
/**
 * All tools exposed by the standalone server, in registration order. The environment is passed in so tests can build
 * the list for any setting without changing process.env.
 */
export declare function buildAllTools(env?: OptInEnv): ToolDef[];
/** All tools of the standalone server, read from process.env when the module loads. */
export declare const allTools: ToolDef[];
/**
 * Names of the built-in tools: every opt-in group, the switch-gated tools included, the loaded custom tools left out.
 * A custom tool may not take one of these names.
 *
 * The switches are not listed by hand. The registry is built with every OMC_ key it reads set to 1: a pass that reads a
 * key not set yet sets it and builds again, until a pass reads no new key. So a switch the registry reads is reserved as
 * soon as it exists.
 */
export declare function builtinToolNames(): Set<string>;
/** Tools currently enabled for standalone ListTools after OMC_DISABLE_TOOLS filtering. */
export declare function getEnabledTools(envValue?: string, tools?: ToolDef[]): ToolDef[];
/** The exact payload returned by the ListTools MCP handler. */
export interface ListToolsEntry {
    name: string;
    description: string;
    inputSchema: {
        type: 'object';
        properties: Record<string, unknown>;
        required: string[];
    };
    annotations?: ToolDef['annotations'];
    _meta?: ToolMeta;
}
/**
 * Build the ListTools response payload exactly as standalone-server.ts sends it.
 * Tests call this directly to exercise the same code path as the live server.
 */
export declare function buildListToolsResponse(envValue?: string, tools?: ToolDef[]): {
    tools: ListToolsEntry[];
};
