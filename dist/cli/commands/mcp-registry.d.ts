/**
 * `omc mcp` - find MCP servers in the Smithery registry and add them.
 *
 * Thin CLI adapter: the registry client lives in src/lib/smithery-registry.ts,
 * the OMC registry write in src/installer/mcp-registry.ts.
 */
import { Command } from 'commander';
import { type UnifiedMcpRegistryEntry } from '../../installer/mcp-registry.js';
export interface McpSearchOptions {
    json?: boolean;
    limit?: number;
}
export type McpServerScope = 'user' | 'project';
export interface McpAddOptions {
    scope?: McpServerScope;
    input?: string[];
    yes?: boolean;
}
export interface McpAddIo {
    confirm?: (question: string) => Promise<boolean>;
    /** Longest wait for the Claude CLI in project scope. */
    claudeTimeoutMs?: number;
}
/** Prints search results; returns the process exit code. */
export declare function runMcpSearch(keyword: string, options: McpSearchOptions): Promise<number>;
/**
 * One argument in the MSVCRT rules that node and claude read on Windows: each quote is escaped with a backslash and the
 * backslashes before it are doubled, so JSON inside JSON arrives unchanged. Quoted when empty or when it holds a space,
 * a tab or a quote; otherwise bare. The caller keeps cmd.exe characters out of the argument: cmd.exe has no escape for `%` or `!`.
 */
export declare function quoteMsvcrtArg(arg: string): string;
/**
 * The config as the JSON argument of `claude mcp add-json`. Each cmd.exe character (`& | < > ( ) ^ % !`) is written as a JSON
 * `\uXXXX` escape. Such a character can only sit inside a JSON string, so the escape parses back to the same text and the
 * config is unchanged, while cmd.exe, which reads the line twice on Windows, never sees it.
 */
export declare function jsonArgument(config: unknown): string;
/**
 * The command line for `cmd /d /s /c`: the arguments quoted for the MSVCRT rules. No cmd.exe character may remain anywhere on
 * the line, not even inside quotes, because the .cmd shim makes cmd.exe read the expanded line a second time. A line that
 * still carries one is refused before cmd.exe starts.
 */
export declare function buildWindowsCmdLine(command: string, args: readonly string[]): string;
/** Whether the scope already holds a server with this name. */
export declare function hasMcpServer(scope: McpServerScope, name: string): boolean;
/**
 * Writes one server entry in the scope, replacing the entry with this name when `replaces` is set. A project entry is
 * removed before its replacement is added, so the previous entry is added back when the new one cannot be added.
 */
export declare function setMcpServer(scope: McpServerScope, name: string, config: UnifiedMcpRegistryEntry, replaces: boolean): Promise<string>;
/** Writes one server entry in the scope and returns the line to print. */
export declare function writeMcpServer(scope: McpServerScope, name: string, config: UnifiedMcpRegistryEntry, replaces?: boolean): Promise<string>;
/** Removes one server entry from the scope it was written to and returns the line to print. */
export declare function removeMcpServer(scope: McpServerScope, name: string, timeoutMs?: number): Promise<string>;
/** Adds a Smithery server to the user scope (OMC registry) or the project scope (Claude Code); returns the exit code. */
export declare function runMcpAdd(qualifiedName: string, options: McpAddOptions, io?: McpAddIo): Promise<number>;
export declare function mcpCommand(): Command;
