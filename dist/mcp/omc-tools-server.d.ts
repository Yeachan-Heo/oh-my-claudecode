/**
 * OMC Tools Server - In-process MCP server for custom tools
 *
 * Exposes the tools of the standalone registry (tool-registry.ts), plus the interop tools when
 * OMC_INTEROP_TOOLS_ENABLED=1, via the Claude Agent SDK's createSdkMcpServer helper for local
 * Node.js Agent SDK integrations. This is not a VS Code extension host or CI runner by itself.
 */
import { type ToolCategory } from "../constants/index.js";
export { DISABLE_TOOLS_GROUP_MAP, parseDisabledGroups } from "./disable-tools.js";
export interface OmcToolContext {
    workingDirectory?: string;
}
interface ToolDef {
    name: string;
    description: string;
    describe?: () => string;
    category?: ToolCategory;
    schema: Record<string, unknown>;
    _meta?: {
        'anthropic/requiresUserInteraction'?: boolean;
    };
    handler: (args: unknown, context?: OmcToolContext) => Promise<{
        content: Array<{
            type: 'text';
            text: string;
        }>;
        isError?: boolean;
    }>;
}
export declare const allTools: ToolDef[];
/** Build an in-process MCP server whose tool handlers receive the given session context. */
export declare function createOmcToolsServer(context?: OmcToolContext): import("@anthropic-ai/claude-agent-sdk").McpSdkServerConfigWithInstance;
/**
 * In-process MCP server exposing all OMC custom tools
 *
 * Tools will be available as mcp__t__<tool_name>.
 * Tools in disabled groups (via OMC_DISABLE_TOOLS) are excluded at startup.
 */
export declare const omcToolsServer: import("@anthropic-ai/claude-agent-sdk").McpSdkServerConfigWithInstance;
/** One in-process server per target project, so a session in another project does not query the host cwd. */
export declare const MAX_CACHED_OMC_TOOL_SERVERS = 32;
/** The in-process server bound to a session's captured working directory (shared per directory). */
export declare function getOmcToolsServerForWorkingDirectory(workingDirectory: string): import("@anthropic-ai/claude-agent-sdk").McpSdkServerConfigWithInstance;
/** Async callers share the same eagerly constructed ESM singleton for the host working directory. */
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
    includeReportMetric?: boolean;
    includeOutput?: boolean;
    includeRecall?: boolean;
    includeDesktop?: boolean;
    includeWish?: boolean;
}
/**
 * Get tool names filtered by category.
 * Uses category metadata instead of string heuristics.
 */
export declare function getOmcToolNames(options?: ToolNameFilterOptions): string[];
/** The names of getOmcToolNames that an SDK session may pre-approve: tools the host confirms on each call are left out. */
export declare function getPreApprovableOmcToolNames(options?: ToolNameFilterOptions): string[];
/**
 * Test-only helper for deterministic category-filter verification independent of env startup state.
 */
export declare function _getAllToolNamesForTests(options?: ToolNameFilterOptions): string[];
