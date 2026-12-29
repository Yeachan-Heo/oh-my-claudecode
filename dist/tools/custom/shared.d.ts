/**
 * The limits and the result shape shared by the custom tools of every kind (module files and command files).
 */
import type { ToolDef } from '../../mcp/tool-registry.js';
/** A custom tool result, in bytes (UTF-8), frame included. */
export declare const CUSTOM_RESULT_LIMIT_BYTES: number;
/** The most output that api.exec keeps of each stream. A program that prints more makes the call fail. */
export declare const API_EXEC_MAX_BUFFER_BYTES: number;
/** A module file whose import and factory run longer than this is skipped at load. */
export declare const CUSTOM_LOAD_LIMIT_MS = 5000;
/** A custom tool call that runs longer than this is answered with an error. */
export declare const CUSTOM_CALL_LIMIT_MS = 60000;
/** The longest description a custom tool may carry. */
export declare const DESCRIPTION_LIMIT = 4096;
/** The names a custom tool may take. Built-in names are refused separately. */
export declare const NAME_PATTERN: RegExp;
/**
 * Caps and frames a result: the frame's own bytes count against the limit. `dropped` is the number of bytes a collector
 * cut before `text` (see capToolText); the cut note counts them.
 */
export declare function frameCustomResult(text: string, tool: string, dropped?: number): string;
export declare function errorResult(text: string): Awaited<ReturnType<ToolDef['handler']>>;
/** An error result whose text comes from outside (a handler's message): framed and capped like any custom result. */
export declare function framedErrorResult(text: string, tool: string, dropped?: number): Awaited<ReturnType<ToolDef['handler']>>;
/** Rejects a call that runs past the call limit. The handler's own work is not stopped. */
export declare function withCallLimit<T>(name: string, run: () => Promise<T>): Promise<T>;
/** Rejects `run` when it has not settled within `ms`. The work itself is not stopped, only abandoned. */
export declare function withLimit<T>(name: string, ms: number, run: () => Promise<T>): Promise<T>;
