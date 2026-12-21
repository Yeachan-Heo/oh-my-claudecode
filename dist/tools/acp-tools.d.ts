import type { ToolDef } from '../mcp/tool-registry.js';
export declare const ACP_REPLY_MAX_BYTES = 8000;
/** A turn without a timeout input is cancelled after this many seconds: the tool call is never left waiting on an adapter forever. */
export declare const ACP_TOOL_DEFAULT_TIMEOUT_SECONDS = 600;
/** Clips a reply to at most ACP_REPLY_MAX_BYTES, on a character boundary, and names the full stream. */
export declare function clipReply(text: string, eventsPath: string): string;
export declare const acpTools: ToolDef[];
