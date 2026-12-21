/**
 * The limits and the result shape shared by the custom tools of every kind (module files and command files).
 */

import type { ToolDef } from '../../mcp/tool-registry.js';
import { capToolText, frameUntrusted } from '../tool-output.js';

/** A custom tool result, in bytes (UTF-8), frame included. */
export const CUSTOM_RESULT_LIMIT_BYTES = 64 * 1024;
/** A custom tool call that runs longer than this is answered with an error. */
export const CUSTOM_CALL_LIMIT_MS = 60_000;
/** The longest description a custom tool may carry. */
export const DESCRIPTION_LIMIT = 4096;
/** The names a custom tool may take. Built-in names are refused separately. */
export const NAME_PATTERN = /^[a-z][a-z0-9_]{2,40}$/;

/** Caps and frames a result: the frame's own bytes count against the limit. */
export function frameCustomResult(text: string, tool: string): string {
  const meta = { tool, source: 'custom' };
  const overhead = Buffer.byteLength(frameUntrusted('', meta));
  return frameUntrusted(capToolText(text, CUSTOM_RESULT_LIMIT_BYTES - overhead), meta);
}

/** An error result. With `tool`, the text is capped and framed as untrusted: use it for a text that can carry the call's arguments or a tool's own message. */
export function errorResult(text: string, tool?: string): Awaited<ReturnType<ToolDef['handler']>> {
  return { content: [{ type: 'text', text: tool === undefined ? text : frameCustomResult(text, tool) }], isError: true };
}

/** Rejects a call that runs past the call limit. The handler's own work is not stopped. */
export async function withCallLimit<T>(name: string, run: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${name} timed out after ${CUSTOM_CALL_LIMIT_MS} ms`)),
      CUSTOM_CALL_LIMIT_MS,
    );
    timer.unref();
  });
  try {
    return await Promise.race([run(), limit]);
  } finally {
    clearTimeout(timer);
  }
}
