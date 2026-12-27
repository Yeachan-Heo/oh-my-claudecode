/**
 * Computer-use predicates shared by the PreToolUse guard and `omc mcp call` (computer-use.mjs).
 */

/** True for an MCP tool whose server segment contains `cua` in any letter case, before any `__`. */
export function isComputerTool(toolName: unknown): boolean;

/** True for a server name that contains `cua` in any letter case, before any `__`. */
export function isComputerServer(serverName: unknown): boolean;

/**
 * True when the command, or an argument of a stdio entry, has a file name that contains `cua-driver` in any letter case
 * (`qwen-cua-driver mcp`, `/opt/bin/qwen-cua-driver`). Directories on the path do not count.
 */
export function isComputerDriverEntry(command: unknown, args: unknown): boolean;

/** True when OMC_COMPUTER is set to 1. */
export function computerUseEnabled(): boolean;
