/**
 * OMC Tools Server - In-process MCP server for custom tools
 *
 * Exposes the tools of the standalone registry (tool-registry.ts), plus the interop tools when
 * OMC_INTEROP_TOOLS_ENABLED=1, via the Claude Agent SDK's createSdkMcpServer helper for local
 * Node.js Agent SDK integrations. This is not a VS Code extension host or CI runner by itself.
 */
export { DISABLE_TOOLS_GROUP_MAP, parseDisabledGroups } from "./disable-tools.js";
/**
 * In-process MCP server exposing all OMC custom tools
 *
 * Tools will be available as mcp__t__<tool_name>.
 * Tools in disabled groups (via OMC_DISABLE_TOOLS) are excluded at startup.
 */
export declare const omcToolsServer: import("@anthropic-ai/claude-agent-sdk").McpSdkServerConfigWithInstance;
/** Async callers share the same eagerly constructed ESM singleton. */
export declare function getOmcToolsServer(): Promise<import("@anthropic-ai/claude-agent-sdk").McpSdkServerConfigWithInstance>;
/**
 * Tool names in MCP format for allowedTools configuration.
 * Only includes tools that are enabled (not disabled via OMC_DISABLE_TOOLS).
 */
export declare const omcToolNames: string[];
interface ToolNameFilterOptions {
    includeLsp?: boolean;
    includeAst?: boolean;
    includePython?: boolean;
    includeSkills?: boolean;
    includeState?: boolean;
    includeNotepad?: boolean;
    includeMemory?: boolean;
    includeTrace?: boolean;
    includeInterop?: boolean;
    includeSharedMemory?: boolean;
    includeDeepinit?: boolean;
    includeWiki?: boolean;
    includeTaskList?: boolean;
    includeAgentResult?: boolean;
}
/**
 * Get tool names filtered by category.
 * Uses category metadata instead of string heuristics.
 */
export declare function getOmcToolNames(options?: ToolNameFilterOptions): string[];
/**
 * Test-only helper for deterministic category-filter verification independent of env startup state.
 */
export declare function _getAllToolNamesForTests(options?: ToolNameFilterOptions): string[];
