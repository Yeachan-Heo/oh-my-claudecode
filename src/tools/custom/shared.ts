/**
 * The limits and the result shape shared by the custom tools of every kind (module files and command files).
 */

import type { ToolDef } from '../../mcp/tool-registry.js';
import { capToolText, frameUntrusted } from '../tool-output.js';

/** A custom tool result, in bytes (UTF-8), frame included. */
export const CUSTOM_RESULT_LIMIT_BYTES = 64 * 1024;
/** The most output that api.exec keeps of each stream. A program that prints more makes the call fail. */
export const API_EXEC_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
/** A module file whose import and factory run longer than this is skipped at load. */
export const CUSTOM_LOAD_LIMIT_MS = 5_000;
/** A custom tool call that runs longer than this is answered with an error. */
export const CUSTOM_CALL_LIMIT_MS = 60_000;
/** The longest description a custom tool may carry. */
export const DESCRIPTION_LIMIT = 4096;
/** The names a custom tool may take. Built-in names are refused separately. */
export const NAME_PATTERN = /^[a-z][a-z0-9_]{2,40}$/;

/**
 * Caps and frames a result: the frame's own bytes count against the limit. `dropped` is the number of bytes a collector
 * cut before `text` (see capToolText); the cut note counts them.
 */
export function frameCustomResult(text: string, tool: string, dropped = 0): string {
  const meta = { tool, source: 'custom' };
  const overhead = Buffer.byteLength(frameUntrusted('', meta));
  return frameUntrusted(capToolText(text, CUSTOM_RESULT_LIMIT_BYTES - overhead, dropped), meta);
}

export function errorResult(text: string): Awaited<ReturnType<ToolDef['handler']>> {
  return { content: [{ type: 'text', text }], isError: true };
}

/** An error result whose text comes from outside (a handler's message): framed and capped like any custom result. */
export function framedErrorResult(text: string, tool: string, dropped = 0): Awaited<ReturnType<ToolDef['handler']>> {
  return { content: [{ type: 'text', text: frameCustomResult(text, tool, dropped) }], isError: true };
}

/** Rejects a call that runs past the call limit. The handler's own work is not stopped. */
export function withCallLimit<T>(name: string, run: () => Promise<T>): Promise<T> {
  return withLimit(name, CUSTOM_CALL_LIMIT_MS, run);
}

/** Rejects `run` when it has not settled within `ms`. The work itself is not stopped, only abandoned. */
export async function withLimit<T>(name: string, ms: number, run: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    // Not unref'd: a load that never settles keeps the server up until the limit answers it, so startup cannot exit first.
    timer = setTimeout(() => reject(new Error(`${name} timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([run(), limit]);
  } finally {
    clearTimeout(timer);
  }
}
