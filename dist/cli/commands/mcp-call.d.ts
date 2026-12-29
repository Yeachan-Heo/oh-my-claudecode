/**
 * `omc mcp servers`, `omc mcp tools` and `omc mcp call` - list the MCP servers of
 * the Claude config (user and local scope), the project .mcp.json (project scope) and the enabled plugins,
 * and call their tools from the shell.
 *
 * The client is the MCP TypeScript SDK. OMC keeps no OAuth tokens and does not use the
 * login of Claude Code: a server that answers 401 is reported with what to do instead.
 * `tools` and `call` start the server or connect to it, so they need OMC_MCP_CALL=1.
 */
import type { Command } from 'commander';
export interface McpServersOptions {
    json?: boolean;
}
export interface McpTargetOptions {
    allowProjectServers?: boolean;
    stdio?: string;
    url?: string;
}
export interface McpToolsOptions extends McpTargetOptions {
    json?: boolean;
}
export interface McpCallOptions extends McpToolsOptions {
    args?: string;
}
/** Builds the tool arguments from --args (a JSON object) and key=value pairs; a key given twice is a usage error. */
export declare function buildToolArguments(pairs: readonly string[], argsJson: string | undefined): Record<string, unknown>;
/** Lists the servers of the Claude config, the project .mcp.json and the enabled plugins; reads config and plugin files only, starts nothing. */
export declare function runMcpServers(options: McpServersOptions): Promise<number>;
export declare function runMcpTools(name: string, options: McpToolsOptions): Promise<number>;
export declare function runMcpCall(name: string, tool: string, pairs: readonly string[], options: McpCallOptions): Promise<number>;
/** Registers the servers, tools and call subcommands on the `omc mcp` group. */
export declare function addMcpCallCommands(mcp: Command): void;
